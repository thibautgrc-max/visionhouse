-- Apply as schema owner after schema.sql, never automatically during build.
BEGIN;
CREATE TABLE IF NOT EXISTS public.vh_notifications (
  id uuid PRIMARY KEY,
  event_key text NOT NULL UNIQUE CHECK (event_key ~ '^[0-9a-f]{64}$'),
  event_type text NOT NULL CHECK (event_type IN ('order.paid','shipment.shipped','shipment.label_ready','shipment.delivered','admin.alert')),
  recipient text NOT NULL CHECK (recipient ~ '^[0-9a-f]{64}$'),
  payload jsonb NOT NULL CHECK (jsonb_typeof(payload->'encrypted') = 'string' AND payload ? 'encrypted'),
  status text NOT NULL DEFAULT 'pending' CHECK (status IN ('pending','processing','sent','failed','unknown')),
  attempts integer NOT NULL DEFAULT 0 CHECK (attempts BETWEEN 0 AND 6),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  claimed_until timestamptz,
  provider_id text,
  sent_at timestamptz,
  last_error text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  CHECK ((status = 'processing') = (claimed_until IS NOT NULL)),
  CHECK (status <> 'sent' OR (provider_id IS NOT NULL AND sent_at IS NOT NULL))
);
CREATE INDEX IF NOT EXISTS vh_notifications_pending_idx ON public.vh_notifications(next_attempt_at, created_at)
  WHERE status IN ('pending','failed');
CREATE INDEX IF NOT EXISTS vh_notifications_claim_idx ON public.vh_notifications(claimed_until) WHERE status = 'processing';

-- Durable, minimal order events; no PII, no provider calls in triggers.
CREATE TABLE IF NOT EXISTS public.vh_notification_events (
  order_key uuid NOT NULL REFERENCES public.vh_orders(key),
  event_type text NOT NULL CHECK (event_type IN ('paid','label_ready','shipped','conflict','unknown')),
  next_attempt_at timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (order_key,event_type)
);
CREATE INDEX IF NOT EXISTS vh_notification_events_due_idx ON public.vh_notification_events(next_attempt_at);
CREATE OR REPLACE FUNCTION public.vh_capture_notification_events() RETURNS trigger
LANGUAGE plpgsql SET search_path = pg_catalog AS $$
BEGIN
  IF NEW.status = 'paid' AND OLD.status IS DISTINCT FROM NEW.status THEN
    INSERT INTO public.vh_notification_events(order_key,event_type) VALUES (NEW.key,'paid') ON CONFLICT DO NOTHING;
  END IF;
  IF NEW.shipment_status = 'label_created' AND NEW.label_url IS NOT NULL AND (OLD.label_url IS DISTINCT FROM NEW.label_url OR OLD.shipment_status IS DISTINCT FROM NEW.shipment_status) THEN
    INSERT INTO public.vh_notification_events(order_key,event_type) VALUES (NEW.key,'label_ready') ON CONFLICT DO NOTHING;
  END IF;
  IF NEW.shipment_status = 'shipped' AND OLD.shipment_status IS DISTINCT FROM NEW.shipment_status THEN
    INSERT INTO public.vh_notification_events(order_key,event_type) VALUES (NEW.key,'shipped') ON CONFLICT DO NOTHING;
  END IF;
  IF NEW.payment_conflict IS NOT NULL AND OLD.payment_conflict IS DISTINCT FROM NEW.payment_conflict THEN
    INSERT INTO public.vh_notification_events(order_key,event_type) VALUES (NEW.key,'conflict') ON CONFLICT DO NOTHING;
  END IF;
  IF NEW.shipment_status = 'unknown' AND OLD.shipment_status IS DISTINCT FROM NEW.shipment_status THEN
    INSERT INTO public.vh_notification_events(order_key,event_type) VALUES (NEW.key,'unknown') ON CONFLICT DO NOTHING;
  END IF;
  RETURN NEW;
END;
$$;
CREATE OR REPLACE TRIGGER vh_capture_notifications
AFTER UPDATE ON public.vh_orders FOR EACH ROW EXECUTE FUNCTION public.vh_capture_notification_events();
REVOKE ALL ON public.vh_notifications, public.vh_notification_events FROM PUBLIC;
REVOKE ALL ON FUNCTION public.vh_capture_notification_events() FROM PUBLIC;
GRANT SELECT, INSERT, UPDATE ON public.vh_notifications TO vh_app;
GRANT SELECT, INSERT, UPDATE, DELETE ON public.vh_notification_events TO vh_app;
GRANT EXECUTE ON FUNCTION public.vh_capture_notification_events() TO vh_app;
COMMIT;
