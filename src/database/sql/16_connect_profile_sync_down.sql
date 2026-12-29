-- Stops the sync. Details already copied stay as they are.
DO $$
BEGIN
  IF to_regclass('public.profiles') IS NOT NULL THEN
    DROP TRIGGER IF EXISTS profiles_push_to_sales ON public.profiles;
  END IF;
END $$;

DROP TRIGGER IF EXISTS users_push_to_connect ON sales.users;
DROP FUNCTION IF EXISTS sales.pull_user_from_connect();
DROP FUNCTION IF EXISTS sales.push_user_to_connect();
