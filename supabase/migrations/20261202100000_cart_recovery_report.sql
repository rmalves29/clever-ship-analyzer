-- Relatório do menu "Carrinho abandonado": uma linha por carrinho do período, já cruzada com
--   - a automação de carrinho (whatsapp_automation_runs, evento carrinho_abandonado);
--   - as mensagens que saíram de fato (wa_campaign_recipients, event_key = id do carrinho);
--   - o fluxo antigo de recuperação (purchase_recovery_attempts);
--   - o primeiro pedido pago do mesmo cliente (id ou e-mail) depois do carrinho, dentro da janela.
-- Cada pedido conta para um carrinho só (o mais recente antes dele), para não somar a mesma venda duas vezes.
-- Somente leitura. Devolve um único jsonb para não esbarrar no limite de 1000 linhas da API.

create or replace function crm.cart_recovery_carts(p_since timestamptz, p_before timestamptz, p_window_days integer default 7)
returns jsonb
language sql
stable
set search_path to 'crm', 'public'
as $$
with carts as materialized (
  select
    c.id,
    c.customer_id,
    nullif(lower(btrim(c.email)), '') as email,
    coalesce(
      nullif(btrim(c.phone), ''),
      nullif(btrim(c.raw_data -> 'shippingAddress' ->> 'phone'), ''),
      nullif(btrim(c.raw_data -> 'billingAddress' ->> 'phone'), ''),
      nullif(btrim(c.raw_data -> 'customer' ->> 'phone'), '')
    ) as phone,
    coalesce(c.total_price, 0) as total,
    c.created_at,
    c.checkout_url,
    nullif(c.raw_data ->> 'completedAt', '') as completed_at,
    coalesce(
      nullif(btrim(c.raw_data -> 'customer' ->> 'firstName'), ''),
      nullif(btrim(c.raw_data -> 'shippingAddress' ->> 'firstName'), ''),
      nullif(btrim(c.raw_data -> 'billingAddress' ->> 'firstName'), '')
    ) as first_name,
    (
      select jsonb_agg(jsonb_build_object('title', li ->> 'title', 'quantity', li -> 'quantity', 'price', li -> 'variant' -> 'price'))
      from jsonb_array_elements(
        case when jsonb_typeof(c.raw_data -> 'lineItems' -> 'nodes') = 'array' then c.raw_data -> 'lineItems' -> 'nodes' else '[]'::jsonb end
      ) as li
    ) as items
  from shopify_abandoned_checkouts c
  where c.created_at >= p_since and c.created_at < p_before
),
cart_autos as materialized (
  select id from whatsapp_automations where segment_type = 'evento:carrinho_abandonado'
),
runs as materialized (
  select distinct on (r.context_key)
    r.context_key, r.status, r.last_error, r.current_step_id, r.enrolled_at, r.updated_at
  from whatsapp_automation_runs r
  where r.automation_id in (select id from cart_autos)
    and r.enrolled_at >= p_since
    and r.context_key like 'checkout:%'
  order by r.context_key, r.enrolled_at desc
),
msgs as materialized (
  select
    r.event_key,
    count(*) filter (where r.status in ('sent', 'delivered', 'read')) as sent,
    count(*) filter (where r.status = 'read') as read_count,
    count(*) filter (where r.status = 'failed') as failed,
    count(*) filter (where r.status not in ('sent', 'delivered', 'read', 'failed', 'cancelled')) as queued,
    min(r.sent_at) filter (where r.status in ('sent', 'delivered', 'read')) as first_sent_at,
    jsonb_agg(
      jsonb_build_object('step', cp.automation_step_id, 'status', r.status, 'sentAt', r.sent_at, 'error', r.error_code)
      order by r.created_at
    ) as steps
  from wa_campaign_recipients r
  join wa_campaigns cp on cp.id = r.campaign_id
  where cp.automation_id in (select id from cart_autos)
    and r.created_at >= p_since
    and r.event_key is not null
  group by r.event_key
),
legacy as materialized (
  select distinct on (a.source_id)
    a.source_id, a.status, a.exit_reason, a.initial_sent_at, a.reminder_sent_at
  from purchase_recovery_attempts a
  where a.source = 'checkout' and a.attempt_at >= p_since and a.attempt_at < p_before
  order by a.source_id, a.created_at desc
),
od as materialized (
  select o.id, o.order_number, o.customer_id, nullif(lower(btrim(o.email)), '') as email, o.created_at, coalesce(o.total_price, 0) as total
  from shopify_orders o
  where o.created_at >= p_since
    and o.created_at < p_before + make_interval(days => p_window_days)
    and o.cancelled_at is null
    and lower(o.financial_status) in ('paid', 'partially_paid', 'partially_refunded')
),
pairs as (
  select c.id as cart_id, c.created_at as cart_at, o.id as order_id, o.created_at as order_at
  from carts c
  join od o on o.customer_id = c.customer_id
  where c.customer_id is not null
    and o.created_at >= c.created_at
    and o.created_at < c.created_at + make_interval(days => p_window_days)
  union
  select c.id, c.created_at, o.id, o.created_at
  from carts c
  join od o on o.email = c.email
  where c.email is not null
    and o.created_at >= c.created_at
    and o.created_at < c.created_at + make_interval(days => p_window_days)
),
by_order as (
  select distinct on (order_id) order_id, cart_id, order_at
  from pairs
  order by order_id, cart_at desc, cart_id
),
cart_order as (
  select distinct on (cart_id) cart_id, order_id
  from by_order
  order by cart_id, order_at asc, order_id
)
select coalesce(jsonb_agg(row_to_json(t)::jsonb order by t."createdAt" desc), '[]'::jsonb)
from (
  select
    c.id,
    c.created_at as "createdAt",
    c.total,
    c.customer_id as "customerId",
    coalesce(c.first_name, nullif(btrim(cu.first_name), '')) as "firstName",
    coalesce(c.phone, nullif(btrim(cu.phone), '')) as phone,
    c.email,
    c.checkout_url as "checkoutUrl",
    c.completed_at as "completedAt",
    coalesce(c.items, '[]'::jsonb) as items,
    coalesce(cu.tags_custom @> array['sem-automacao']::text[], false) as "blockedTag",
    r.status as "runStatus",
    r.last_error as "runReason",
    r.current_step_id as "runStep",
    r.enrolled_at as "runEnrolledAt",
    coalesce(m.sent, 0) as "messagesSent",
    coalesce(m.read_count, 0) as "messagesRead",
    coalesce(m.failed, 0) as "messagesFailed",
    coalesce(m.queued, 0) as "messagesQueued",
    m.first_sent_at as "firstSentAt",
    coalesce(m.steps, '[]'::jsonb) as steps,
    l.status as "legacyStatus",
    l.exit_reason as "legacyReason",
    l.initial_sent_at as "legacyInitialSentAt",
    l.reminder_sent_at as "legacyReminderSentAt",
    o.id as "orderId",
    o.order_number as "orderNumber",
    o.created_at as "orderAt",
    o.total as "orderTotal"
  from carts c
  left join shopify_customers cu on cu.id = c.customer_id
  left join runs r on r.context_key = 'checkout:' || c.id
  left join msgs m on m.event_key = c.id
  left join legacy l on l.source_id = c.id
  left join cart_order co on co.cart_id = c.id
  left join od o on o.id = co.order_id
) t;
$$;

revoke all on function crm.cart_recovery_carts(timestamptz, timestamptz, integer) from public, anon, authenticated;
grant execute on function crm.cart_recovery_carts(timestamptz, timestamptz, integer) to service_role;
