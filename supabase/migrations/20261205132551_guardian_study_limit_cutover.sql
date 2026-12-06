BEGIN;

LOCK TABLE public.decks IN SHARE ROW EXCLUSIVE MODE;

REVOKE INSERT, UPDATE, DELETE ON public.decks FROM PUBLIC, anon, authenticated;
REVOKE INSERT (id, owner_user_id, name, daily_study_limit, new_limit_per_day, created_at, updated_at, deleted_at),
       UPDATE (id, owner_user_id, name, daily_study_limit, new_limit_per_day, created_at, updated_at, deleted_at)
  ON public.decks FROM PUBLIC, anon, authenticated;
GRANT INSERT (owner_user_id, name) ON public.decks TO authenticated;

DO $$
BEGIN
  IF has_column_privilege('authenticated', 'public.decks', 'daily_study_limit', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.decks', 'daily_study_limit', 'INSERT')
     OR has_column_privilege('authenticated', 'public.decks', 'owner_user_id', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.decks', 'deleted_at', 'UPDATE')
     OR has_column_privilege('authenticated', 'public.decks', 'deleted_at', 'INSERT')
     OR has_table_privilege('authenticated', 'public.decks', 'DELETE')
  THEN
    RAISE EXCEPTION 'Guardian cutover requires removal of inherited deck writes';
  END IF;
END;
$$;

UPDATE guardian_private.rollout SET enabled = true WHERE singleton;

COMMIT;
