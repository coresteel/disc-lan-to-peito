# Resenha — chat, chamadas e compartilhamento de tela

App estilo Discord, simples e direto:

- **Login com e-mail e senha** (Supabase Auth)
- **Liberação de usuários**: quem se cadastra fica "Aguardando aprovação" até um administrador liberar. O **primeiro usuário cadastrado vira admin automaticamente**.
- **Canais de texto** com mensagens em tempo real
- **Canais de voz** com chamada de áudio, câmera e **compartilhamento de tela** (com áudio do sistema no Chrome/Edge)
- Indicador de quem está falando, quem está em cada sala e quem está online
- Painel de admin: liberar, bloquear e tornar admin
- **Mensagens**: editar, responder, apagar, reações com emoji, fixar, busca, formatação (`**negrito**`, `*itálico*`, `__sublinhado__`, `~~riscado~~`, `||spoiler||`, `` `código` ``, `> citação`), links clicáveis e emojis grandes
- **Anexos**: imagens, vídeos e arquivos de até 10 MB (botão +, colar com Ctrl+V ou arrastar para o chat)
- **Menções** com `@nome` (com autocompletar) e `@everyone`, "fulano está digitando…"
- **Não lidas**: canal em negrito, contador vermelho de menções, número na aba e notificação na área de trabalho
- **Mensagens diretas** (privado entre duas pessoas)
- **Perfil**: foto, "sobre mim", status (Disponível, Ausente, Não perturbe, Invisível) e status personalizado; fica "Ausente" sozinho depois de 10 min parado
- **Voz**: volume individual de cada pessoa, escolha do microfone e da saída de áudio, supressão de ruído e atalhos (`Ctrl+Shift+M` / `Ctrl+Shift+D`)
- Admin pode editar o nome e o **tópico** dos canais
- **Convites**: qualquer membro gera um link (com validade e limite de usos); quem cria a conta por ele entra **já liberado**, sem esperar o admin
- **Transmissão de tela** com escolha de qualidade (720p, 1080p, 1080p 60 FPS ou Fonte), **modo foco** (clique numa tela para assistir grande) e selo "AO VIVO"
- **Aperte para falar** (push-to-talk) com tecla configurável; ensurdecer também silencia o microfone (como no Discord) e aparece para os outros

> **Atualizando de uma versão anterior?** Rode o `supabase/schema.sql` inteiro de novo no SQL Editor. Ele só acrescenta o que falta (tabelas, colunas, regras e o armazenamento de arquivos) e não apaga nada.

Não tem build nem servidor próprio: é um site estático (HTML + CSS + JS) que roda direto no **GitHub Pages**. O Supabase guarda os dados e faz a "apresentação" entre os participantes. O áudio e o vídeo vão **direto de um computador para o outro** (WebRTC peer-to-peer), sem passar por servidor, o que deixa o atraso o menor possível.

```
resenha/
├── index.html          ← página única do app
├── css/style.css       ← visual
├── js/config.js        ← ⚠️ SUAS CHAVES DO SUPABASE VÃO AQUI
├── js/app.js           ← login, canais, chat, DMs, perfil, admin
├── js/markdown.js      ← formatação das mensagens
├── js/emoji.js         ← seletor de emojis
├── js/call.js          ← chamadas e tela compartilhada (WebRTC)
├── js/supabase.js      ← conexão com o Supabase
├── js/icons.js         ← ícones
└── supabase/schema.sql ← banco de dados (rodar 1 vez no Supabase)
```

---

## Passo a passo (uns 10 minutos)

### 1. Criar o projeto no Supabase
1. Acesse [supabase.com](https://supabase.com) → **New project**.
2. Escolha um nome, uma senha do banco e a região mais próxima (ex.: *South America (São Paulo)*).

### 2. Criar o banco de dados
1. No projeto, abra **SQL Editor** → **New query**.
2. Cole **todo** o conteúdo de `supabase/schema.sql` e clique em **Run**.

Isso cria as tabelas, as regras de segurança e os canais `#geral` e `Sala de voz`.

### 3. Deixar o tempo real só para usuários liberados
1. Vá em **Realtime** → **Settings**.
2. **Desative** a opção de acesso público (*Allow public access*), deixando só canais privados.

Com isso, só quem foi **liberado por um admin** consegue entrar nas chamadas, ver quem está online e receber mensagens.

### 4. Configurar o login
Em **Authentication**:
- **Sign In / Providers → Email**: você pode **desligar "Confirm email"**. Como o admin já precisa liberar cada conta, a confirmação por e-mail é opcional. Se deixar ligada, o usuário precisa clicar no link do e-mail antes do primeiro login.
- **URL Configuration → Site URL**: coloque o endereço do seu site no GitHub Pages (passo 6), ex.: `https://seu-usuario.github.io/resenha/`.

### 5. Colocar as chaves no app
1. No Supabase: **Project Settings → API** (ou **API Keys**).
2. Copie a **Project URL** e a chave **anon public** (ou *publishable*).
3. Cole as duas em `js/config.js`:

```js
export const SUPABASE_URL = 'https://abcdefgh.supabase.co';
export const SUPABASE_ANON_KEY = 'eyJhbGciOi...';
```

> Essa chave **pode** ficar pública no GitHub. Quem protege os dados são as regras de segurança (RLS) do `schema.sql`. **Nunca** coloque a chave `service_role`/secret no app.

### 6. Publicar no GitHub Pages
```bash
cd resenha
git init
git add .
git commit -m "Primeira versão do Resenha"
git branch -M main
git remote add origin https://github.com/SEU-USUARIO/resenha.git
git push -u origin main
```
No GitHub: **Settings → Pages → Build and deployment → Deploy from a branch → `main` / `(root)`** → **Save**.
Em 1–2 minutos o site fica em `https://SEU-USUARIO.github.io/resenha/`.

### 7. Primeiro acesso
1. Abra o site e clique em **Criar conta**. **Você será o administrador.**
2. Mande o link para a sua turma. Cada pessoa cria a conta e fica aguardando.
3. Clique no **escudo** ao lado do nome do servidor (aparece um número vermelho quando tem gente esperando) e clique em **Liberar**. A tela da pessoa abre o app sozinha em até 10 segundos.

---

## Como usar

| Ação | Onde |
|---|---|
| Entrar numa chamada | Clique num canal de **voz** |
| Mutar / desmutar | Botão de microfone (embaixo à esquerda ou na chamada) |
| Desativar o áudio dos outros | Botão de fone |
| Ligar câmera | Botão de câmera na chamada |
| **Convidar amigos** | Ícone de pessoa com **+** ao lado do nome do servidor → copie o link e mande |
| **Transmitir a tela** | Botão de monitor na chamada (ou na barra "Voz conectada") → escolha a qualidade → tela, janela ou aba. Para enviar o som, marque "Compartilhar áudio" |
| Assistir uma tela grande | Clique no quadro da transmissão (clique de novo ou no botão de grade para voltar) |
| Aperte para falar | Configurações → Voz e vídeo → Modo de entrada |
| Tela cheia | Passe o mouse no vídeo → botão no canto, ou dê dois cliques |
| Voltar ao chat sem sair da chamada | Clique num canal de texto. A barra verde "Voz conectada" continua lá |
| Criar / editar / excluir canais (admin) | Botão **+** ao lado de "Canais de texto/voz" / engrenagem e lixeira ao passar o mouse |
| Reagir, responder, editar, fixar, apagar | Passe o mouse na mensagem → barra no canto direito. Seta ↑ com a caixa vazia edita a sua última mensagem |
| Mandar arquivo | Botão **+** na caixa de texto, Ctrl+V ou arrastar para o chat |
| Mensagem direta | Clique em alguém na lista de membros → **Enviar mensagem** (ou **+** em "Mensagens diretas") |
| Mensagens fixadas / buscar | Ícone 📌 e campo **Buscar** no topo do chat |
| Mudar status | Clique na sua foto, embaixo à esquerda |
| Nome, foto, sobre mim, microfone, notificações | Engrenagem embaixo à esquerda (ou clique no seu nome) |
| Volume de uma pessoa na chamada | Passe o mouse no quadro dela → alto-falante no canto |

---

## Qualidade da chamada e limites (importante)

- **Atraso**: a mídia vai direto entre os participantes, então o atraso depende basicamente da internet de cada um. Em redes boas fica bem baixo.
- **Tamanho do grupo**: no modo peer-to-peer, cada pessoa envia o próprio vídeo para todas as outras. Funciona muito bem com **até ~6–8 pessoas**. Para salas maiores (ex.: 20+ com vídeo), o caminho é um servidor de mídia (SFU), como o LiveKit. Dá para trocar só o `js/call.js` no futuro.
- **Redes difíceis (TURN)**: alguns usuários (redes de empresa, alguns 4G/5G, roteadores restritivos) não conseguem conexão direta e aparecem como "sem conexão". A solução é adicionar um **servidor TURN** em `ICE_SERVERS` no `js/config.js`. Opções: Metered, Cloudflare (TURN) ou um `coturn` próprio numa VPS. Para uso em grupo fechado, credenciais fixas no config resolvem. Para uso público, prefira credenciais temporárias.
- **Compartilhar tela no celular**: o iPhone/iPad não permite compartilhar a tela pelo navegador, e o Android tem suporte limitado. No celular dá para entrar, falar, ouvir, usar a câmera e **assistir** às telas compartilhadas.
- **Navegadores**: Chrome, Edge, Firefox e Safari recentes. O áudio do sistema na tela compartilhada só funciona no Chrome/Edge.
- **Plano grátis do Supabase**: sobra para um grupo pequeno/médio. Ele só é usado para chat e para conectar as chamadas; o vídeo em si não passa por lá. Os anexos ocupam o armazenamento (1 GB no plano grátis); as fotos de perfil são reduzidas para 256 px antes de enviar.
- **Privacidade dos anexos**: os arquivos ficam num bucket público. O link tem um código aleatório (ninguém "adivinha"), mas quem receber o link consegue abrir, inclusive anexos de mensagens diretas.

## Testar no seu computador
O navegador só libera microfone/câmera em `https://` ou em `localhost`:
```bash
npx serve .        # ou: python3 -m http.server 8080
```
Abra `http://localhost:3000` (ou `:8080`) em duas janelas, uma delas anônima, com contas diferentes.

## Problemas comuns
- **"Falha na conexão em tempo real"**: rode o `schema.sql` de novo (ele cria as regras do Realtime) e confira o passo 3.
- **"Não foi possível carregar seu perfil"**: o `schema.sql` não foi rodado, ou a conta foi criada antes dele. Rode-o (ele cria os perfis que faltam).
- **Me tranquei fora / preciso de outro admin**: no SQL Editor:
  `update profiles set status='approved', is_admin=true where username='seu_nome';`
- **Um participante fica "conectando…"**: rede bloqueando conexão direta. Configure um TURN (veja acima).
