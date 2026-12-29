#!/bin/sh
# One-shot MinIO bootstrap, run by the minio-init service. Idempotent.
set -eu
: "${MINIO_ROOT_USER:?}" "${MINIO_ROOT_PASSWORD:?}"
: "${S3_APP_ACCESS_KEY_ID:?}" "${S3_APP_SECRET_ACCESS_KEY:?}"
: "${S3_BUCKET_UPLOADS:?}" "${S3_BUCKET_EXPORTS:?}"

export MC_CONFIG_DIR=/tmp/.mc
mc alias set jee http://minio:9000 "$MINIO_ROOT_USER" "$MINIO_ROOT_PASSWORD" >/dev/null

for b in "$S3_BUCKET_UPLOADS" "$S3_BUCKET_EXPORTS"; do
  mc mb --ignore-existing "jee/$b"
  # Versioning makes accidental deletes and overwrites recoverable (runbooks/backup-restore-drill.md).
  mc version enable "jee/$b"
done

umask 077
cat > /tmp/jee-app-policy.json <<EOF
{
  "Version": "2012-10-17",
  "Statement": [
    {
      "Effect": "Allow",
      "Action": ["s3:GetBucketLocation", "s3:ListBucket", "s3:ListBucketMultipartUploads"],
      "Resource": ["arn:aws:s3:::${S3_BUCKET_UPLOADS}", "arn:aws:s3:::${S3_BUCKET_EXPORTS}"]
    },
    {
      "Effect": "Allow",
      "Action": ["s3:GetObject", "s3:PutObject", "s3:DeleteObject", "s3:AbortMultipartUpload", "s3:ListMultipartUploadParts"],
      "Resource": ["arn:aws:s3:::${S3_BUCKET_UPLOADS}/*", "arn:aws:s3:::${S3_BUCKET_EXPORTS}/*"]
    }
  ]
}
EOF
mc admin policy create jee jee-app /tmp/jee-app-policy.json
mc admin user add jee "$S3_APP_ACCESS_KEY_ID" "$S3_APP_SECRET_ACCESS_KEY"
# No grep in the image; match with case instead.
case "$(mc admin user info jee "$S3_APP_ACCESS_KEY_ID")" in
  *jee-app*) ;;
  *) mc admin policy attach jee jee-app --user "$S3_APP_ACCESS_KEY_ID" ;;
esac
rm -f /tmp/jee-app-policy.json
echo "minio-init: buckets, policy and app user ready"
