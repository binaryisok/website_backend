-- Leave pre-existing accounts unattested.
ALTER TABLE accounts
  ADD COLUMN age_attested_at timestamptz,
  ADD COLUMN client_surface text CHECK (client_surface IN ('web', 'android')),
  ADD CHECK ((age_attested_at IS NULL) = (client_surface IS NULL));

CREATE FUNCTION protect_attestation() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.age_attested_at IS NOT NULL AND
     (OLD.age_attested_at, OLD.client_surface) IS DISTINCT FROM
     (NEW.age_attested_at, NEW.client_surface) THEN
    RAISE EXCEPTION 'Registration attestation is immutable';
  END IF;
  RETURN NEW;
END $$;
CREATE TRIGGER immutable_attestation BEFORE UPDATE OF age_attested_at, client_surface
ON accounts FOR EACH ROW EXECUTE FUNCTION protect_attestation();
