BEGIN;

CREATE SCHEMA guardian_private AUTHORIZATION s10_migration_owner;
REVOKE ALL ON SCHEMA guardian_private FROM PUBLIC, anon, authenticated, service_role;

CREATE TABLE guardian_private.rollout (
  singleton boolean PRIMARY KEY CHECK (singleton),
  enabled boolean NOT NULL DEFAULT false
);
INSERT INTO guardian_private.rollout (singleton) VALUES (true);

CREATE TABLE guardian_private.links (
  child_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES auth.users(id) ON DELETE SET NULL,
  link_id uuid NOT NULL UNIQUE DEFAULT gen_random_uuid(),
  suspended boolean NOT NULL DEFAULT false,
  CHECK (parent_id IS DISTINCT FROM child_id)
);
CREATE INDEX guardian_parent_idx ON guardian_private.links (parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE guardian_private.invites (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  child_id uuid NOT NULL UNIQUE REFERENCES auth.users(id) ON DELETE CASCADE,
  parent_id uuid REFERENCES auth.users(id) ON DELETE CASCADE,
  digest bytea NOT NULL UNIQUE,
  verification_code text,
  expires_at timestamptz NOT NULL
);
CREATE INDEX guardian_invite_parent_idx ON guardian_private.invites (parent_id) WHERE parent_id IS NOT NULL;

CREATE TABLE guardian_private.claim_attempts (
  actor_id uuid PRIMARY KEY REFERENCES auth.users(id) ON DELETE CASCADE,
  window_until timestamptz NOT NULL,
  attempts integer NOT NULL
);

CREATE TABLE guardian_private.audit (
  id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recorded_at timestamptz NOT NULL DEFAULT statement_timestamp(),
  actor_id uuid NOT NULL,
  child_id uuid NOT NULL,
  link_id uuid,
  deck_id uuid,
  study_limit integer,
  operation text NOT NULL CHECK (operation IN ('link','suspend','release','limit'))
);

ALTER TABLE guardian_private.rollout ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_private.links ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_private.invites ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_private.claim_attempts ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_private.audit ENABLE ROW LEVEL SECURITY;
ALTER TABLE guardian_private.rollout OWNER TO s10_migration_owner;
ALTER TABLE guardian_private.links OWNER TO s10_migration_owner;
ALTER TABLE guardian_private.invites OWNER TO s10_migration_owner;
ALTER TABLE guardian_private.claim_attempts OWNER TO s10_migration_owner;
ALTER TABLE guardian_private.audit OWNER TO s10_migration_owner;
REVOKE ALL ON ALL TABLES IN SCHEMA guardian_private FROM PUBLIC, anon, authenticated, service_role;
GRANT SELECT (user_id, display_name) ON public.users_profile TO s10_migration_owner;

-- Keep the old application working until the atomic cutover.
GRANT INSERT (owner_user_id, name), UPDATE (daily_study_limit) ON public.decks TO authenticated;

CREATE FUNCTION guardian_private.actor() RETURNS uuid
LANGUAGE plpgsql STABLE SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  claims jsonb;
  actor_id uuid;
BEGIN
  actor_id := public.ai_s13_authenticated_actor();
  IF actor_id IS NOT NULL THEN
    claims := current_setting('request.jwt.claims', true)::jsonb;
    IF claims->'aud' IN ('"authenticated"'::jsonb, '["authenticated"]'::jsonb)
      AND NOT (claims ? 'client_id')
      AND claims->>'is_anonymous' IS DISTINCT FROM 'true' THEN
      RETURN actor_id;
    END IF;
  END IF;
  RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
END;
$$;

CREATE FUNCTION guardian_private.lock_accounts(first_id uuid, second_id uuid DEFAULT NULL) RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE lock_key bigint;
BEGIN
  FOR lock_key IN
    SELECT DISTINCT hashtextextended('guardian:' || account_id::text, 0)
      FROM unnest(ARRAY[first_id, second_id]) AS account_id
      WHERE account_id IS NOT NULL ORDER BY 1
  LOOP
    PERFORM pg_advisory_xact_lock(lock_key);
  END LOOP;
END;
$$;

CREATE FUNCTION guardian_private.enabled() RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog, pg_temp AS $$
  SELECT enabled FROM guardian_private.rollout WHERE singleton
$$;

-- Closing intake waits for admitted invitation changes to finish.
CREATE FUNCTION guardian_private.require_new_links_open() RETURNS void
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE accepting boolean;
BEGIN
  SELECT enabled INTO accepting FROM guardian_private.rollout WHERE singleton FOR SHARE;
  IF accepting IS DISTINCT FROM true THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
END;
$$;

CREATE FUNCTION public.guardian_bootstrap() RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor_id uuid := guardian_private.actor();
  enabled boolean := guardian_private.enabled();
  self_link guardian_private.links%ROWTYPE;
BEGIN
  SELECT * INTO self_link FROM guardian_private.links WHERE child_id = actor_id;
  RETURN jsonb_build_object(
    'enabled', enabled,
    'canInvite', enabled AND self_link.link_id IS NULL AND NOT EXISTS (
      SELECT 1 FROM guardian_private.links WHERE parent_id = actor_id
    ),
    'self', jsonb_build_object('linkId', self_link.link_id, 'status', CASE
      WHEN self_link.link_id IS NULL THEN 'unmanaged'
      WHEN self_link.parent_id IS NULL OR self_link.suspended THEN 'suspended'
      ELSE 'managed' END),
    'children', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('childId', l.child_id, 'linkId', l.link_id,
        'label', COALESCE(p.display_name, '学習者')) ORDER BY p.display_name, l.child_id)
        FROM guardian_private.links l LEFT JOIN public.users_profile p ON p.user_id = l.child_id
        WHERE l.parent_id = actor_id AND NOT l.suspended
    ), '[]'::jsonb),
    'pending', COALESCE((
      SELECT jsonb_agg(jsonb_build_object('inviteId', i.id, 'status', CASE
        WHEN i.parent_id IS NULL THEN 'open' WHEN i.child_id = actor_id THEN 'confirm' ELSE 'waiting' END,
        'expiresAt', i.expires_at, 'verificationCode', i.verification_code) ORDER BY i.expires_at)
        FROM guardian_private.invites i
        WHERE (i.child_id = actor_id OR i.parent_id = actor_id) AND i.expires_at > statement_timestamp()
    ), '[]'::jsonb)
  );
END;
$$;

CREATE FUNCTION public.guardian_create_invite() RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor_id uuid := guardian_private.actor();
  code text := encode(extensions.gen_random_bytes(16), 'hex');
  invite guardian_private.invites%ROWTYPE;
BEGIN
  PERFORM guardian_private.lock_accounts(actor_id);
  IF EXISTS (SELECT FROM guardian_private.links WHERE child_id = actor_id OR parent_id = actor_id) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
  DELETE FROM guardian_private.invites WHERE child_id = actor_id;
  PERFORM guardian_private.require_new_links_open();
  INSERT INTO guardian_private.invites (child_id, digest, expires_at)
    VALUES (actor_id, extensions.digest(code, 'sha256'), clock_timestamp() + interval '10 minutes')
    RETURNING * INTO invite;
  RETURN jsonb_build_object('inviteId', invite.id, 'code', code, 'expiresAt', invite.expires_at);
END;
$$;

CREATE FUNCTION public.guardian_claim_invite(p_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor_id uuid := guardian_private.actor();
  attempt_count integer;
  attempted_at timestamptz;
  invite guardian_private.invites%ROWTYPE;
BEGIN
  IF guardian_private.enabled() IS DISTINCT FROM true THEN RETURN NULL; END IF;
  PERFORM guardian_private.lock_accounts(actor_id);
  attempted_at := clock_timestamp();
  INSERT INTO guardian_private.claim_attempts AS a (actor_id, window_until, attempts)
    VALUES (actor_id, attempted_at + interval '10 minutes', 1)
    ON CONFLICT ON CONSTRAINT claim_attempts_pkey DO UPDATE SET
      attempts = CASE WHEN a.window_until <= attempted_at THEN 1 ELSE least(a.attempts + 1, 11) END,
      window_until = CASE WHEN a.window_until <= attempted_at THEN excluded.window_until ELSE a.window_until END
    RETURNING attempts INTO attempt_count;
  IF attempt_count > 10 OR p_code IS NULL OR p_code !~ '^[0-9a-f]{32}$'
      OR EXISTS (SELECT FROM guardian_private.links WHERE child_id = actor_id) THEN
    RETURN NULL;
  END IF;
  SELECT * INTO invite FROM guardian_private.invites i
    WHERE i.digest = extensions.digest(p_code, 'sha256') AND i.child_id <> actor_id
      AND i.parent_id IS NULL FOR UPDATE;
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM guardian_private.require_new_links_open();
  IF invite.expires_at <= clock_timestamp() THEN RETURN NULL; END IF;
  UPDATE guardian_private.invites i
    SET parent_id = actor_id, verification_code = encode(extensions.gen_random_bytes(4), 'hex')
    WHERE i.id = invite.id
    RETURNING * INTO invite;
  RETURN jsonb_build_object('inviteId', invite.id, 'verificationCode', invite.verification_code, 'expiresAt', invite.expires_at);
END;
$$;

CREATE FUNCTION public.guardian_cancel_invite(p_invite_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor_id uuid := guardian_private.actor();
BEGIN
  DELETE FROM guardian_private.invites i WHERE i.id = p_invite_id AND (i.child_id = actor_id OR i.parent_id = actor_id);
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted'; END IF;
  RETURN jsonb_build_object('inviteId', p_invite_id);
END;
$$;

CREATE FUNCTION public.guardian_confirm_invite(p_invite_id uuid, p_verification_code text) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE
  actor_id uuid := guardian_private.actor();
  candidate uuid;
  confirmed_link uuid;
  expires_at_value timestamptz;
BEGIN
  SELECT parent_id INTO candidate FROM guardian_private.invites WHERE id = p_invite_id AND child_id = actor_id;
  IF candidate IS NULL OR candidate = actor_id OR p_verification_code IS NULL THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
  PERFORM guardian_private.lock_accounts(actor_id, candidate);
  SELECT expires_at INTO expires_at_value FROM guardian_private.invites
    WHERE id = p_invite_id AND child_id = actor_id AND parent_id = candidate
      AND verification_code = p_verification_code FOR UPDATE;
  IF NOT FOUND OR EXISTS (
    SELECT FROM guardian_private.links
    WHERE child_id IN (actor_id, candidate) OR parent_id = actor_id
  ) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
  PERFORM guardian_private.require_new_links_open();
  IF expires_at_value <= clock_timestamp() THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
  DELETE FROM guardian_private.invites WHERE id = p_invite_id;
  INSERT INTO guardian_private.links (child_id, parent_id) VALUES (actor_id, candidate) RETURNING link_id INTO confirmed_link;
  DELETE FROM guardian_private.invites WHERE child_id = candidate OR parent_id = actor_id;
  INSERT INTO guardian_private.audit (actor_id, child_id, link_id, operation) VALUES (actor_id, actor_id, confirmed_link, 'link');
  RETURN jsonb_build_object('linkId', confirmed_link);
END;
$$;

CREATE FUNCTION guardian_private.write_limit(actor_id uuid, child_id uuid, link_id uuid, deck_id uuid, study_limit integer) RETURNS jsonb
LANGUAGE plpgsql SET search_path = pg_catalog, pg_temp AS $$
DECLARE affected_deck uuid;
BEGIN
  IF study_limit IS NULL OR study_limit NOT BETWEEN 1 AND 100 THEN
    RAISE EXCEPTION USING ERRCODE = '22023', MESSAGE = 'Invalid study limit';
  END IF;
  UPDATE public.decks d SET daily_study_limit = study_limit
    WHERE d.id = deck_id AND d.owner_user_id = child_id AND d.deleted_at IS NULL RETURNING d.id INTO affected_deck;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted'; END IF;
  INSERT INTO guardian_private.audit (actor_id, child_id, link_id, deck_id, study_limit, operation)
    VALUES (actor_id, child_id, link_id, affected_deck, study_limit, 'limit');
  RETURN jsonb_build_object('deckId', affected_deck, 'dailyStudyLimit', study_limit);
END;
$$;

CREATE FUNCTION public.guardian_set_own_limit(p_deck_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor_id uuid := guardian_private.actor();
BEGIN
  PERFORM guardian_private.lock_accounts(actor_id);
  IF EXISTS (SELECT FROM guardian_private.links WHERE child_id = actor_id) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
  RETURN guardian_private.write_limit(actor_id, actor_id, NULL, p_deck_id, p_limit);
END;
$$;

CREATE FUNCTION public.guardian_list_child_decks(p_child_id uuid, p_link_id uuid) RETURNS jsonb
LANGUAGE plpgsql STABLE SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor_id uuid := guardian_private.actor();
BEGIN
  IF NOT EXISTS (SELECT FROM guardian_private.links WHERE child_id = p_child_id AND parent_id = actor_id AND link_id = p_link_id AND NOT suspended) THEN
    RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted';
  END IF;
  RETURN COALESCE((
    SELECT jsonb_agg(jsonb_build_object('deckId', d.id, 'name', d.name, 'dailyStudyLimit', d.daily_study_limit) ORDER BY d.created_at, d.id)
      FROM public.decks d WHERE d.owner_user_id = p_child_id AND d.deleted_at IS NULL
  ), '[]'::jsonb);
END;
$$;

CREATE FUNCTION public.guardian_set_child_limit(p_child_id uuid, p_link_id uuid, p_deck_id uuid, p_limit integer) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor_id uuid := guardian_private.actor();
BEGIN
  PERFORM guardian_private.lock_accounts(p_child_id);
  PERFORM 1 FROM guardian_private.links WHERE child_id = p_child_id AND parent_id = actor_id AND link_id = p_link_id AND NOT suspended FOR UPDATE;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted'; END IF;
  RETURN guardian_private.write_limit(actor_id, p_child_id, p_link_id, p_deck_id, p_limit);
END;
$$;

CREATE FUNCTION public.guardian_suspend(p_link_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
DECLARE actor_id uuid := guardian_private.actor();
BEGIN
  PERFORM guardian_private.lock_accounts(actor_id);
  UPDATE guardian_private.links SET suspended = true
    WHERE child_id = actor_id AND link_id = p_link_id AND NOT suspended AND parent_id IS NOT NULL;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted'; END IF;
  INSERT INTO guardian_private.audit (actor_id, child_id, link_id, operation) VALUES (actor_id, actor_id, p_link_id, 'suspend');
  RETURN jsonb_build_object('linkId', p_link_id);
END;
$$;

CREATE FUNCTION public.guardian_release(p_actor_id uuid, p_child_id uuid, p_link_id uuid) RETURNS jsonb
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, pg_temp AS $$
BEGIN
  PERFORM guardian_private.lock_accounts(p_child_id);
  DELETE FROM guardian_private.links
    WHERE child_id = p_child_id AND parent_id = p_actor_id AND link_id = p_link_id AND NOT suspended;
  IF NOT FOUND THEN RAISE EXCEPTION USING ERRCODE = '42501', MESSAGE = 'Guardian operation not permitted'; END IF;
  INSERT INTO guardian_private.audit (actor_id, child_id, link_id, operation) VALUES (p_actor_id, p_child_id, p_link_id, 'release');
  RETURN jsonb_build_object('linkId', p_link_id);
END;
$$;

REVOKE ALL ON ALL FUNCTIONS IN SCHEMA guardian_private FROM PUBLIC, anon, authenticated, service_role;

DO $$
DECLARE
  signature text;
  public_signatures text[] := ARRAY[
    'guardian_bootstrap()', 'guardian_create_invite()', 'guardian_claim_invite(text)',
    'guardian_cancel_invite(uuid)', 'guardian_confirm_invite(uuid,text)',
    'guardian_set_own_limit(uuid,integer)', 'guardian_list_child_decks(uuid,uuid)',
    'guardian_set_child_limit(uuid,uuid,uuid,integer)', 'guardian_suspend(uuid)',
    'guardian_release(uuid,uuid,uuid)'
  ];
BEGIN
  FOREACH signature IN ARRAY public_signatures LOOP
    EXECUTE format('ALTER FUNCTION public.%s OWNER TO s10_migration_owner', signature);
    EXECUTE format('REVOKE ALL ON FUNCTION public.%s FROM PUBLIC, anon, authenticated, service_role', signature);
    IF signature = 'guardian_release(uuid,uuid,uuid)' THEN
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO service_role', signature);
    ELSE
      EXECUTE format('GRANT EXECUTE ON FUNCTION public.%s TO authenticated', signature);
    END IF;
  END LOOP;
END;
$$;

ALTER FUNCTION guardian_private.actor() OWNER TO s10_migration_owner;
ALTER FUNCTION guardian_private.lock_accounts(uuid,uuid) OWNER TO s10_migration_owner;
ALTER FUNCTION guardian_private.enabled() OWNER TO s10_migration_owner;
ALTER FUNCTION guardian_private.require_new_links_open() OWNER TO s10_migration_owner;
ALTER FUNCTION guardian_private.write_limit(uuid,uuid,uuid,uuid,integer) OWNER TO s10_migration_owner;

COMMIT;
