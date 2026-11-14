-- =====================================================================
--  RESENHA — esquema do banco de dados (Supabase / PostgreSQL)
--  Como usar: Supabase > SQL Editor > New query > cole tudo > Run.
--  Pode rodar de novo sem problemas (é idempotente).
-- =====================================================================

-- ---------------------------------------------------------------------
-- 1. TABELAS
-- ---------------------------------------------------------------------

-- Perfil de cada usuário (criado automaticamente no cadastro)
create table if not exists public.profiles (
  id          uuid primary key references auth.users(id) on delete cascade,
  username    text not null check (char_length(username) between 2 and 32),
  status      text not null default 'pending'
              check (status in ('pending', 'approved', 'blocked')),
  is_admin    boolean not null default false,
  created_at  timestamptz not null default now()
);

-- Canais (texto ou voz), como no Discord
create table if not exists public.channels (
  id          uuid primary key default gen_random_uuid(),
  name        text not null check (char_length(name) between 1 and 40),
  kind        text not null check (kind in ('text', 'voice')),
  position    int  not null default 0,
  created_by  uuid references public.profiles(id) on delete set null,
  created_at  timestamptz not null default now()
);

-- Mensagens dos canais de texto
create table if not exists public.messages (
  id          uuid primary key default gen_random_uuid(),
  channel_id  uuid not null references public.channels(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  content     text not null check (char_length(content) between 1 and 2000),
  created_at  timestamptz not null default now()
);
create index if not exists messages_channel_created_idx
  on public.messages (channel_id, created_at desc);

-- ---------------------------------------------------------------------
-- 2. FUNÇÕES AUXILIARES
-- ---------------------------------------------------------------------

create or replace function public.is_approved()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles where id = auth.uid() and status = 'approved'
  );
$$;

create or replace function public.is_admin()
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.profiles
    where id = auth.uid() and status = 'approved' and is_admin
  );
$$;

-- Cria o perfil quando alguém se cadastra.
-- O PRIMEIRO usuário do sistema vira administrador já liberado;
-- todos os demais entram como "pending" até um admin liberar.
create or replace function public.handle_new_user()
returns trigger language plpgsql security definer set search_path = public as $$
declare
  first_user boolean;
  uname text;
begin
  select not exists (select 1 from public.profiles) into first_user;

  uname := left(coalesce(nullif(trim(new.raw_user_meta_data ->> 'username'), ''),
                         split_part(new.email, '@', 1)), 32);
  if char_length(uname) < 2 then
    uname := uname || '_' || substr(new.id::text, 1, 4);
  end if;

  insert into public.profiles (id, username, status, is_admin)
  values (new.id, uname,
          case when first_user then 'approved' else 'pending' end,
          first_user)
  on conflict (id) do nothing;

  return new;
end;
$$;

drop trigger if exists on_auth_user_created on auth.users;
create trigger on_auth_user_created
  after insert on auth.users
  for each row execute function public.handle_new_user();

-- Impede que um usuário comum mude o próprio status ou vire admin.
-- (No SQL Editor, onde não há usuário logado, a alteração é permitida.)
create or replace function public.protect_profile()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  if auth.uid() is not null and not public.is_admin() then
    new.status   := old.status;
    new.is_admin := old.is_admin;
  end if;
  new.created_at := old.created_at;
  return new;
end;
$$;

drop trigger if exists protect_profile on public.profiles;
create trigger protect_profile
  before update on public.profiles
  for each row execute function public.protect_profile();

-- Lista de usuários com e-mail — só para administradores
create or replace function public.admin_list_users()
returns table (id uuid, username text, email text, status text,
               is_admin boolean, created_at timestamptz)
language plpgsql stable security definer set search_path = public as $$
begin
  if not public.is_admin() then
    raise exception 'Apenas administradores podem listar usuários';
  end if;
  return query
    select p.id, p.username, u.email::text, p.status, p.is_admin, p.created_at
    from public.profiles p
    join auth.users u on u.id = p.id
    order by (p.status = 'pending') desc, p.created_at desc;
end;
$$;

-- ---------------------------------------------------------------------
-- 3. SEGURANÇA (Row Level Security)
-- ---------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.channels enable row level security;
alter table public.messages enable row level security;

-- profiles
drop policy if exists "ver perfis" on public.profiles;
create policy "ver perfis" on public.profiles
  for select to authenticated
  using (id = auth.uid() or public.is_approved());

drop policy if exists "editar perfil" on public.profiles;
create policy "editar perfil" on public.profiles
  for update to authenticated
  using (id = auth.uid() or public.is_admin())
  with check (id = auth.uid() or public.is_admin());

drop policy if exists "admin apaga perfil" on public.profiles;
create policy "admin apaga perfil" on public.profiles
  for delete to authenticated
  using (public.is_admin());

-- channels
drop policy if exists "aprovados veem canais" on public.channels;
create policy "aprovados veem canais" on public.channels
  for select to authenticated using (public.is_approved());

drop policy if exists "admin cria canais" on public.channels;
create policy "admin cria canais" on public.channels
  for insert to authenticated with check (public.is_admin());

drop policy if exists "admin edita canais" on public.channels;
create policy "admin edita canais" on public.channels
  for update to authenticated using (public.is_admin()) with check (public.is_admin());

drop policy if exists "admin apaga canais" on public.channels;
create policy "admin apaga canais" on public.channels
  for delete to authenticated using (public.is_admin());

-- messages
drop policy if exists "aprovados leem mensagens" on public.messages;
create policy "aprovados leem mensagens" on public.messages
  for select to authenticated using (public.is_approved());

drop policy if exists "aprovados enviam mensagens" on public.messages;
create policy "aprovados enviam mensagens" on public.messages
  for insert to authenticated
  with check (public.is_approved() and user_id = auth.uid());

drop policy if exists "apagar mensagens" on public.messages;
create policy "apagar mensagens" on public.messages
  for delete to authenticated
  using (user_id = auth.uid() or public.is_admin());

-- Permissões de acesso às tabelas (projetos novos do Supabase não dão
-- isso automaticamente). Só usuários logados; o RLS acima filtra o resto.
grant usage on schema public to authenticated;
grant select, update, delete on public.profiles to authenticated;
grant select, insert, update, delete on public.channels to authenticated;
grant select, insert, delete on public.messages to authenticated;
grant execute on function public.is_approved(), public.is_admin(),
                          public.admin_list_users() to authenticated;
revoke all on public.profiles, public.channels, public.messages from anon;

-- ---------------------------------------------------------------------
-- 4. REALTIME
-- ---------------------------------------------------------------------

-- Envia mudanças dessas tabelas em tempo real para o app
do $$ begin
  alter publication supabase_realtime add table public.messages;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.channels;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.profiles;
exception when duplicate_object then null; end $$;

-- Só usuários LIBERADOS podem entrar nos canais privados de tempo real
-- (presença online, chamadas de voz/vídeo e compartilhamento de tela).
drop policy if exists "aprovados recebem realtime" on realtime.messages;
create policy "aprovados recebem realtime" on realtime.messages
  for select to authenticated using (public.is_approved());

drop policy if exists "aprovados enviam realtime" on realtime.messages;
create policy "aprovados enviam realtime" on realtime.messages
  for insert to authenticated with check (public.is_approved());

-- ---------------------------------------------------------------------
-- 5. DADOS INICIAIS
-- ---------------------------------------------------------------------

-- Canais padrão (só cria se ainda não existir nenhum canal)
insert into public.channels (name, kind, position)
select * from (values ('geral', 'text', 0), ('Sala de voz', 'voice', 0)) as v(name, kind, position)
where not exists (select 1 from public.channels);

-- Se já existiam usuários antes de rodar este script, cria os perfis deles
insert into public.profiles (id, username, status, is_admin)
select u.id,
       case when char_length(split_part(u.email, '@', 1)) >= 2
            then left(split_part(u.email, '@', 1), 32)
            else split_part(u.email, '@', 1) || '_' || substr(u.id::text, 1, 4) end,
       'pending', false
from auth.users u
on conflict (id) do nothing;

-- Garante que exista pelo menos um admin (o usuário mais antigo)
update public.profiles set status = 'approved', is_admin = true
where id = (select id from public.profiles order by created_at limit 1)
  and not exists (select 1 from public.profiles where is_admin);
