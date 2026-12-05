-- Rastreador do site (Perfil 360, etapa 2): eventos de navegação por visitante, ligados à cliente quando ela se identifica.
-- Só recebe eventos de quem aceitou cookies (o pixel da loja filtra no navegador).

create table if not exists crm.site_events (
  id uuid primary key default gen_random_uuid(),
  visitor_token text not null,
  event_type text not null check (event_type in ('product_viewed','collection_viewed','add_to_cart','checkout_started','checkout_completed','search')),
  product_id bigint,
  product_title text,
  product_type text,
  collection_handle text,
  price numeric(12,2),
  search_query text,
  page_url text,
  occurred_at timestamptz not null default now(),
  created_at timestamptz not null default now()
);
create index if not exists site_events_visitor_idx on crm.site_events (visitor_token, occurred_at desc);
create index if not exists site_events_type_idx on crm.site_events (event_type, occurred_at desc);

create table if not exists crm.site_visitors (
  visitor_token text primary key,
  customer_row_id text,
  first_seen_at timestamptz not null default now(),
  last_seen_at timestamptz not null default now(),
  identified_at timestamptz
);
create index if not exists site_visitors_customer_idx on crm.site_visitors (customer_row_id) where customer_row_id is not null;

alter table crm.site_events enable row level security;
alter table crm.site_visitors enable row level security;
-- sem políticas: só a service role (servidor do CRM) lê e grava.
