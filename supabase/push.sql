-- Phone notifications for Let's Roll. Run once in the Supabase SQL editor.
create table if not exists public.push_keys (id int primary key, public_key text not null, private_key text not null);
create table if not exists public.push_subs (endpoint text primary key, sub jsonb not null, email text, role text, driver text, updated_at timestamptz default now());
alter table public.push_keys enable row level security;   -- no policies: only the server function can read them
alter table public.push_subs enable row level security;
