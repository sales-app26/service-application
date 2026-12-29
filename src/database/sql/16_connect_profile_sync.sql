-- One person, the same details in Pronttera Sales and Pronttera Connect.
--
-- Both portals share this Supabase project's logins, but each keeps its own row:
-- sales.users here, public.profiles in Connect. Connect's trigger on auth.users
-- makes a bare profile ("New User", intern, no department) for every login, so
-- people added in Sales showed up in Connect without their details.
--
-- Shared both ways: name, phone and active. Email goes from Sales to Connect.
-- Never shared: the role. A Connect manager can approve leave; a sales manager can't.
--
-- * Added in Sales: the bare Connect profile becomes an Employee in Sales.
--   A profile that already has a department or another role keeps both.
-- * Leaving Sales marks the Connect profile inactive only for someone whose
--   Connect job is Sales. deactivated_at stays empty on purpose: Connect
--   deletes a person's data 10 days after that date, and only a Connect admin
--   may start that.
-- * Deactivated in Connect (deactivated_at set) wins: Sales can't undo it.
--
-- Where Connect isn't installed (the test database) only the Sales half is
-- created, and it does nothing. Idempotent.

CREATE OR REPLACE FUNCTION sales.push_user_to_connect()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  p             record;
  v_bare        boolean;
  v_placeholder boolean;
  v_sales_job   boolean;
  v_name        text;
  v_first       text;
  v_last        text;
  v_phone       text;
  v_active      boolean;
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RETURN NULL;
  END IF;

  SELECT first_name, last_name, contact_number, department,
         role::text AS role, is_active, deactivated_at
    INTO p
    FROM public.profiles
   WHERE user_id = NEW.id
     FOR UPDATE;
  IF NOT FOUND THEN
    RETURN NULL;
  END IF;

  v_bare        := p.department IS NULL AND p.role = 'intern';
  v_placeholder := p.first_name = 'New' AND p.last_name = 'User';
  v_sales_job   := v_bare
    OR (coalesce(p.department, '') = 'Sales' AND p.role IN ('employee', 'intern'));

  -- Deleted in Sales: the row is anonymised, and that must not reach Connect.
  IF NEW.deleted_at IS NOT NULL THEN
    IF OLD.deleted_at IS NULL AND v_sales_job THEN
      UPDATE public.profiles SET is_active = false WHERE user_id = NEW.id AND is_active;
    END IF;
    RETURN NULL;
  END IF;

  v_first  := p.first_name;
  v_last   := p.last_name;
  v_phone  := p.contact_number;
  v_active := p.is_active;

  v_name := regexp_replace(btrim(NEW.name), '\s+', ' ', 'g');
  IF (v_placeholder OR NEW.name IS DISTINCT FROM OLD.name)
     -- Compared as a whole, so "Mary Ann" + "Lee" isn't split again.
     AND v_name <> regexp_replace(btrim(concat_ws(' ', p.first_name, p.last_name)), '\s+', ' ', 'g')
  THEN
    v_first := split_part(v_name, ' ', 1);
    v_last  := btrim(substr(v_name, length(v_first) + 1));
  END IF;

  IF p.contact_number IS NULL
     OR (TG_OP = 'UPDATE' AND NEW.phone IS DISTINCT FROM OLD.phone) THEN
    v_phone := NEW.phone;
  END IF;

  IF NOT NEW.is_active THEN
    IF v_sales_job AND (v_bare OR OLD.is_active) THEN
      v_active := false;
    END IF;
  ELSIF TG_OP = 'UPDATE' AND NOT OLD.is_active AND p.deactivated_at IS NULL THEN
    v_active := true;
  END IF;

  UPDATE public.profiles
     SET first_name     = v_first,
         last_name      = v_last,
         contact_number = v_phone,
         email          = CASE WHEN TG_OP = 'UPDATE' AND NEW.email IS DISTINCT FROM OLD.email
                               THEN NEW.email ELSE email END,
         is_active      = v_active,
         department     = CASE WHEN v_bare THEN 'Sales' ELSE department END,
         role           = CASE WHEN v_bare THEN 'employee' ELSE role END
   WHERE user_id = NEW.id
     AND (v_bare
          OR (first_name, last_name, contact_number, is_active)
             IS DISTINCT FROM (v_first, v_last, v_phone, v_active)
          OR (TG_OP = 'UPDATE' AND NEW.email IS DISTINCT FROM OLD.email));

  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION sales.pull_user_from_connect()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = ''
AS $$
DECLARE
  v_name       text;
  v_new_name   boolean;
  v_new_phone  boolean;
  v_new_active boolean;
BEGIN
  v_name := regexp_replace(btrim(concat_ws(' ', NEW.first_name, NEW.last_name)), '\s+', ' ', 'g');
  v_new_name := v_name <> ''
    AND (NEW.first_name, NEW.last_name) IS DISTINCT FROM (OLD.first_name, OLD.last_name);
  -- Sales takes Indian mobiles only; any other number stays in Connect.
  v_new_phone := NEW.contact_number IS DISTINCT FROM OLD.contact_number
    AND (NEW.contact_number IS NULL OR NEW.contact_number ~ '^[6-9][0-9]{9}$');
  v_new_active := NEW.is_active IS DISTINCT FROM OLD.is_active;

  UPDATE sales.users u
     SET name      = CASE WHEN v_new_name THEN v_name ELSE u.name END,
         phone     = CASE WHEN v_new_phone THEN NEW.contact_number ELSE u.phone END,
         is_active = CASE WHEN v_new_active THEN NEW.is_active ELSE u.is_active END
   WHERE u.id = NEW.user_id
     AND u.deleted_at IS NULL
     AND ((v_new_name AND u.name IS DISTINCT FROM v_name)
          OR (v_new_phone AND u.phone IS DISTINCT FROM NEW.contact_number)
          OR (v_new_active AND u.is_active IS DISTINCT FROM NEW.is_active));

  RETURN NULL;
END;
$$;

REVOKE ALL ON FUNCTION sales.push_user_to_connect() FROM PUBLIC;
REVOKE ALL ON FUNCTION sales.pull_user_from_connect() FROM PUBLIC;

DROP TRIGGER IF EXISTS users_push_to_connect ON sales.users;
CREATE TRIGGER users_push_to_connect
  AFTER INSERT OR UPDATE OF name, phone, email, is_active, deleted_at ON sales.users
  FOR EACH ROW EXECUTE FUNCTION sales.push_user_to_connect();

DO $$
BEGIN
  IF to_regclass('public.profiles') IS NULL THEN
    RETURN;
  END IF;

  DROP TRIGGER IF EXISTS profiles_push_to_sales ON public.profiles;
  CREATE TRIGGER profiles_push_to_sales
    AFTER UPDATE OF first_name, last_name, contact_number, is_active ON public.profiles
    FOR EACH ROW EXECUTE FUNCTION sales.pull_user_from_connect();

  -- People already added in Sales whose Connect profile was never filled in.
  -- Any other profile is left alone: someone has edited it.
  UPDATE sales.users u
     SET name = u.name
    FROM public.profiles p
   WHERE p.user_id = u.id
     AND u.deleted_at IS NULL
     AND ((p.first_name = 'New' AND p.last_name = 'User')
          OR (p.department IS NULL AND p.role::text = 'intern'));
END $$;
