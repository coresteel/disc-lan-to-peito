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

-- Reações com emoji nas mensagens
create table if not exists public.reactions (
  message_id  uuid not null references public.messages(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  emoji       text not null check (char_length(emoji) between 1 and 32),
  created_at  timestamptz not null default now(),
  primary key (message_id, user_id, emoji)
);

-- Participantes das mensagens diretas (canais do tipo 'dm')
create table if not exists public.dm_members (
  channel_id  uuid not null references public.channels(id) on delete cascade,
  user_id     uuid not null references public.profiles(id) on delete cascade,
  primary key (channel_id, user_id)
);
create index if not exists dm_members_user_idx on public.dm_members (user_id);

-- Até onde cada usuário já leu cada canal (para mostrar "não lidas")
create table if not exists public.channel_reads (
  user_id       uuid not null references public.profiles(id) on delete cascade,
  channel_id    uuid not null references public.channels(id) on delete cascade,
  last_read_at  timestamptz not null default now(),
  primary key (user_id, channel_id)
);

-- Convites: quem cria a conta por um link de convite já entra liberado
create table if not exists public.invites (
  code        text primary key check (code ~ '^[a-z0-9]{6,16}$'),
  created_by  uuid not null references public.profiles(id) on delete cascade,
  max_uses    int check (max_uses is null or max_uses between 1 and 1000),
  uses        int not null default 0,
  expires_at  timestamptz,
  created_at  timestamptz not null default now()
);

-- Colunas novas (também atualiza bancos criados com a versão anterior)
alter table public.profiles add column if not exists avatar_url    text;
alter table public.profiles add column if not exists bio           text;
alter table public.profiles add column if not exists custom_status text;
alter table public.profiles add column if not exists presence      text not null default 'online';
alter table public.channels add column if not exists topic         text;
alter table public.messages add column if not exists edited_at     timestamptz;
alter table public.messages add column if not exists reply_to      uuid references public.messages(id) on delete set null;
alter table public.messages add column if not exists pinned        boolean not null default false;
alter table public.messages add column if not exists attachments   jsonb not null default '[]'::jsonb;

alter table public.profiles drop constraint if exists profiles_extra_ok;
alter table public.profiles add constraint profiles_extra_ok check (
  presence in ('online', 'idle', 'dnd', 'invisible')
  and (bio is null or char_length(bio) <= 190)
  and (custom_status is null or char_length(custom_status) <= 60)
  and (avatar_url is null or avatar_url like 'https://%'));

alter table public.channels drop constraint if exists channels_kind_check;
alter table public.channels add constraint channels_kind_check
  check (kind in ('text', 'voice', 'dm'));
alter table public.channels drop constraint if exists channels_topic_ok;
alter table public.channels add constraint channels_topic_ok
  check (topic is null or char_length(topic) <= 300);

-- Mensagem pode ser só anexo (texto vazio), mas nunca vazia de tudo
alter table public.messages drop constraint if exists messages_content_check;
alter table public.messages add constraint messages_content_check check (
  char_length(content) <= 2000
  and (char_length(content) > 0 or jsonb_array_length(attachments) > 0));
alter table public.messages drop constraint if exists messages_attachments_ok;
alter table public.messages add constraint messages_attachments_ok check (
  jsonb_typeof(attachments) = 'array' and jsonb_array_length(attachments) <= 10);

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
  invited boolean := false;
  uname text;
begin
  select not exists (select 1 from public.profiles) into first_user;

  -- Veio por um link de convite válido? Entra liberado e o convite conta um uso.
  update public.invites set uses = uses + 1
  where code = lower(trim(new.raw_user_meta_data ->> 'invite'))
    and (expires_at is null or expires_at > now())
    and (max_uses is null or uses < max_uses)
  returning true into invited;

  uname := left(coalesce(nullif(trim(new.raw_user_meta_data ->> 'username'), ''),
                         split_part(new.email, '@', 1)), 32);
  if char_length(uname) < 2 then
    uname := uname || '_' || substr(new.id::text, 1, 4);
  end if;

  insert into public.profiles (id, username, status, is_admin)
  values (new.id, uname,
          case when first_user or coalesce(invited, false) then 'approved' else 'pending' end,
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
  -- resenha.invite_ok só é ligado dentro de redeem_invite (não dá para chamar set_config pela API)
  if auth.uid() is not null and not public.is_admin()
     and coalesce(current_setting('resenha.invite_ok', true), '') <> '1' then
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

-- Mensagens diretas: o usuário participa deste canal?
create or replace function public.is_dm_member(cid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select exists (
    select 1 from public.dm_members where channel_id = cid and user_id = auth.uid()
  );
$$;

-- Pode ver/escrever no canal? (liberado e, se for DM, participante)
create or replace function public.can_access_channel(cid uuid)
returns boolean language sql stable security definer set search_path = public as $$
  select public.is_approved() and exists (
    select 1 from public.channels c
    where c.id = cid and (c.kind <> 'dm' or public.is_dm_member(cid))
  );
$$;

-- Abre (ou cria) a conversa direta com outra pessoa e devolve o id do canal
create or replace function public.open_dm(other uuid)
returns uuid language plpgsql security definer set search_path = public as $$
declare
  cid uuid;
begin
  if not public.is_approved() then
    raise exception 'Sem permissão';
  end if;
  if other = auth.uid() then
    raise exception 'Não dá para abrir uma conversa com você mesmo';
  end if;
  if not exists (select 1 from public.profiles where id = other and status = 'approved') then
    raise exception 'Usuário não encontrado';
  end if;

  select c.id into cid
  from public.channels c
  join public.dm_members a on a.channel_id = c.id and a.user_id = auth.uid()
  join public.dm_members b on b.channel_id = c.id and b.user_id = other
  where c.kind = 'dm'
  limit 1;

  if cid is null then
    insert into public.channels (name, kind, created_by)
    values ('dm', 'dm', auth.uid()) returning id into cid;
    insert into public.dm_members (channel_id, user_id)
    values (cid, auth.uid()), (cid, other);
  end if;
  return cid;
end;
$$;

-- Cria um link de convite (qualquer membro liberado). hours/max_uses nulos = sem limite.
create or replace function public.create_invite(hours int default 24, max_uses int default null)
returns text language plpgsql security definer set search_path = public as $$
declare
  c text;
begin
  if not public.is_approved() then
    raise exception 'Sem permissão';
  end if;
  c := substr(replace(gen_random_uuid()::text, '-', ''), 1, 10);
  insert into public.invites (code, created_by, max_uses, expires_at)
  values (c, auth.uid(), max_uses,
          case when hours is null then null else now() + make_interval(hours => hours) end);
  return c;
end;
$$;

-- Dados públicos de um convite (para a tela de login mostrar "fulano te convidou")
create or replace function public.invite_info(c text)
returns table (inviter text, inviter_avatar text, valid boolean)
language sql stable security definer set search_path = public as $$
  select p.username, p.avatar_url,
         (i.expires_at is null or i.expires_at > now())
           and (i.max_uses is null or i.uses < i.max_uses)
  from public.invites i
  join public.profiles p on p.id = i.created_by
  where i.code = lower(trim(c));
$$;

-- Quem já tem conta "aguardando aprovação" usa um convite para entrar
create or replace function public.redeem_invite(c text)
returns boolean language plpgsql security definer set search_path = public as $$
declare
  ok boolean;
begin
  if not exists (select 1 from public.profiles where id = auth.uid() and status = 'pending') then
    return false;
  end if;
  update public.invites set uses = uses + 1
  where code = lower(trim(c))
    and (expires_at is null or expires_at > now())
    and (max_uses is null or uses < max_uses)
  returning true into ok;
  if not coalesce(ok, false) then
    return false;
  end if;
  perform set_config('resenha.invite_ok', '1', true);
  update public.profiles set status = 'approved' where id = auth.uid();
  perform set_config('resenha.invite_ok', '', true);
  return true;
end;
$$;

-- Marca o canal como lido agora (usa o relógio do servidor)
create or replace function public.mark_read(cid uuid)
returns void language plpgsql security definer set search_path = public as $$
begin
  if not public.can_access_channel(cid) then
    return;
  end if;
  insert into public.channel_reads (user_id, channel_id, last_read_at)
  values (auth.uid(), cid, now())
  on conflict (user_id, channel_id) do update set last_read_at = excluded.last_read_at;
end;
$$;

-- Quantas mensagens não lidas (e menções) o usuário tem em cada canal.
-- Conta como menção: <@seu-id>, @everyone e qualquer mensagem direta.
create or replace function public.my_unreads()
returns table (channel_id uuid, unread int, mentions int)
language sql stable security definer set search_path = public as $$
  select m.channel_id,
         count(*)::int,
         (count(*) filter (where c.kind = 'dm'
           or position('<@' || auth.uid()::text || '>' in m.content) > 0
           or m.content ~ '@everyone\M'))::int
  from public.messages m
  join public.channels c on c.id = m.channel_id
  join public.profiles p on p.id = auth.uid()
  left join public.channel_reads r
         on r.channel_id = m.channel_id and r.user_id = auth.uid()
  where p.status = 'approved'
    and m.user_id <> auth.uid()
    and m.created_at > coalesce(r.last_read_at, p.created_at)
    and (c.kind <> 'dm' or public.is_dm_member(c.id))
  group by m.channel_id;
$$;

-- Ao editar uma mensagem: só o autor muda o texto (e ganha "editado");
-- fixar/desafixar é para admins (ou os dois participantes de uma DM).
create or replace function public.protect_message()
returns trigger language plpgsql security definer set search_path = public as $$
begin
  new.id          := old.id;
  new.channel_id  := old.channel_id;
  new.user_id     := old.user_id;
  new.created_at  := old.created_at;
  new.reply_to    := old.reply_to;
  new.attachments := old.attachments;
  if auth.uid() is not null then
    if auth.uid() <> old.user_id then
      new.content   := old.content;
      new.edited_at := old.edited_at;
    elsif new.content is distinct from old.content then
      new.edited_at := now();
    else
      new.edited_at := old.edited_at;
    end if;
    if new.pinned is distinct from old.pinned and not (
      public.is_admin()
      or exists (select 1 from public.channels c where c.id = old.channel_id and c.kind = 'dm')
    ) then
      new.pinned := old.pinned;
    end if;
  end if;
  return new;
end;
$$;

drop trigger if exists protect_message on public.messages;
create trigger protect_message
  before update on public.messages
  for each row execute function public.protect_message();

-- ---------------------------------------------------------------------
-- 3. SEGURANÇA (Row Level Security)
-- ---------------------------------------------------------------------
alter table public.profiles enable row level security;
alter table public.channels enable row level security;
alter table public.messages enable row level security;
alter table public.reactions enable row level security;
alter table public.dm_members enable row level security;
alter table public.channel_reads enable row level security; -- acesso só pelas funções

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
  for select to authenticated
  using (public.is_approved() and (kind <> 'dm' or public.is_dm_member(id)));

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
  for select to authenticated using (public.can_access_channel(channel_id));

drop policy if exists "aprovados enviam mensagens" on public.messages;
create policy "aprovados enviam mensagens" on public.messages
  for insert to authenticated
  with check (public.can_access_channel(channel_id) and user_id = auth.uid());

-- editar o texto (autor) ou fixar (admin / DM); o gatilho protect_message filtra
drop policy if exists "editar mensagens" on public.messages;
create policy "editar mensagens" on public.messages
  for update to authenticated
  using (public.can_access_channel(channel_id) and (
    user_id = auth.uid() or public.is_admin()
    or exists (select 1 from public.channels c where c.id = channel_id and c.kind = 'dm')))
  with check (public.can_access_channel(channel_id));

drop policy if exists "apagar mensagens" on public.messages;
create policy "apagar mensagens" on public.messages
  for delete to authenticated
  using (user_id = auth.uid() or public.is_admin());

-- reactions (o "exists" respeita as regras de messages)
drop policy if exists "ver reações" on public.reactions;
create policy "ver reações" on public.reactions
  for select to authenticated
  using (exists (select 1 from public.messages m where m.id = message_id));

drop policy if exists "reagir" on public.reactions;
create policy "reagir" on public.reactions
  for insert to authenticated
  with check (user_id = auth.uid() and public.is_approved()
              and exists (select 1 from public.messages m where m.id = message_id));

drop policy if exists "tirar reação" on public.reactions;
create policy "tirar reação" on public.reactions
  for delete to authenticated using (user_id = auth.uid());

-- dm_members: cada um vê os participantes das próprias conversas
drop policy if exists "ver participantes da dm" on public.dm_members;
create policy "ver participantes da dm" on public.dm_members
  for select to authenticated using (public.is_dm_member(channel_id));

-- invites: cada um vê/apaga os próprios convites; admin vê/apaga todos.
-- Criar é só pela função create_invite.
alter table public.invites enable row level security;
drop policy if exists "ver convites" on public.invites;
create policy "ver convites" on public.invites
  for select to authenticated using (created_by = auth.uid() or public.is_admin());
drop policy if exists "apagar convites" on public.invites;
create policy "apagar convites" on public.invites
  for delete to authenticated using (created_by = auth.uid() or public.is_admin());
grant select, delete on public.invites to authenticated;
revoke all on public.invites from anon;
grant execute on function public.create_invite(int, int), public.redeem_invite(text) to authenticated;
grant execute on function public.invite_info(text) to anon, authenticated;

-- Permissões de acesso às tabelas (projetos novos do Supabase não dão
-- isso automaticamente). Só usuários logados; o RLS acima filtra o resto.
grant usage on schema public to authenticated;
grant select, update, delete on public.profiles to authenticated;
grant select, insert, update, delete on public.channels to authenticated;
grant select, insert, update, delete on public.messages to authenticated;
grant select, insert, delete on public.reactions to authenticated;
grant select on public.dm_members to authenticated;
grant execute on function public.is_approved(), public.is_admin(),
                          public.admin_list_users(), public.is_dm_member(uuid),
                          public.can_access_channel(uuid), public.open_dm(uuid),
                          public.mark_read(uuid), public.my_unreads() to authenticated;
revoke all on public.profiles, public.channels, public.messages,
              public.reactions, public.dm_members, public.channel_reads from anon;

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
do $$ begin
  alter publication supabase_realtime add table public.reactions;
exception when duplicate_object then null; end $$;
do $$ begin
  alter publication supabase_realtime add table public.dm_members;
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
-- 5. ARQUIVOS (anexos e fotos de perfil)
-- ---------------------------------------------------------------------
-- Bucket público: quem tem o link do arquivo consegue abrir (os links
-- têm um código aleatório, então ninguém "adivinha" um arquivo).
-- Cada usuário só envia/apaga dentro da própria pasta (<id do usuário>/...).
insert into storage.buckets (id, name, public, file_size_limit)
values ('uploads', 'uploads', true, 10485760) -- 10 MB por arquivo
on conflict (id) do update
  set public = excluded.public, file_size_limit = excluded.file_size_limit;

drop policy if exists "resenha: enviar arquivos" on storage.objects;
create policy "resenha: enviar arquivos" on storage.objects
  for insert to authenticated
  with check (bucket_id = 'uploads' and public.is_approved()
              and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "resenha: ver os próprios arquivos" on storage.objects;
create policy "resenha: ver os próprios arquivos" on storage.objects
  for select to authenticated
  using (bucket_id = 'uploads' and (storage.foldername(name))[1] = auth.uid()::text);

drop policy if exists "resenha: apagar arquivos" on storage.objects;
create policy "resenha: apagar arquivos" on storage.objects
  for delete to authenticated
  using (bucket_id = 'uploads' and (storage.foldername(name))[1] = auth.uid()::text);

-- ---------------------------------------------------------------------
-- 6. DADOS INICIAIS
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

-- Na primeira vez que o recurso de "não lidas" é instalado, considera
-- tudo como lido (senão o histórico inteiro apareceria como novo)
do $$ begin
  if not exists (select 1 from public.channel_reads) then
    insert into public.channel_reads (user_id, channel_id, last_read_at)
    select p.id, c.id, now() from public.profiles p cross join public.channels c
    on conflict do nothing;
  end if;
end $$;
