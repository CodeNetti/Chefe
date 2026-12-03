// Domínio do Chefe — conferência automática de pedidos no WhatsApp.
//
// Fluxo:
//  1. Fica escutando UM grupo do WhatsApp (config.grupo).
//  2. Mensagem que começa com "Cliente:" é tratada como pedido.
//  3. Confere cada item pelo COD na planilha: quantidade × preço = valor da linha.
//  4. Tudo certo  -> envia o pedido (sem os códigos) ao contato do cliente,
//                    reage ✅ na mensagem original e posta a cópia de controle no grupo.
//     Algo errado -> reage ❌ e responde no grupo com os erros. NÃO envia ao cliente.
//     Conferido mas contato não encontrado -> reage ❓ e pergunta no grupo para quem enviar.
//  5. Grupo Tratamento de Texto (config.grupoTratamento, opcional): recebe pedidos bagunçados,
//     monta no formato certo (src/tratamento.js), pergunta o que não entender e posta no grupo
//     de pedidos, onde o passo 3 confere normalmente.

const path = require('path');
const fs = require('fs');
const qrcode = require('qrcode-terminal');
const { Client, NoAuth } = require('whatsapp-web.js');

const { parsePedido } = require('./parser');
const { Catalogo } = require('./catalogo');
const { conferir } = require('./conferencia');
const { resolverDestino, contatoPorNumero, descreverContato } = require('./contatos');
const { Registro } = require('./registro');
const M = require('./mensagens');
const { log, normalizar, esperarAleatorio } = require('./util');
const { comTimeout, listarGrupos, listarContatos, escolherGrupo, explicarErroGrupo } = require('./whatsapp');
const T = require('./tratamento');
const { criarLicenca, CODIGO_SAIDA_BLOQUEADO, INTERVALO_VERIFICACAO_MS } = require('./licenca');

const RAIZ = path.resolve(__dirname, '..');
const config = JSON.parse(fs.readFileSync(path.join(RAIZ, 'config.json'), 'utf8'));
const catalogo = new Catalogo(path.resolve(RAIZ, config.planilhaProdutos));
const registro = new Registro(RAIZ);

let grupoId = null; // grupo de pedidos
let grupoTratamentoId = null; // grupo Tratamento de Texto (opcional)
const enviadosPeloSistema = new Set();

// Perguntas do Tratamento de Texto aguardando resposta.
// chave = ID da mensagem de pergunta -> { original, rascunhos, r, pend } (só em memória)
const pendentesTratamento = new Map();

// Perguntas "para quem envio?" aguardando resposta no grupo.
// chave = ID da mensagem de pergunta -> { original, resultado, opcoes }
// (fica só em memória: se o sistema reiniciar, poste o pedido de novo)
const escolhasPendentes = new Map();

// Pergunta "reler as mensagens antigas?" aguardando SIM/NÃO, por grupo.
// chave = ID do grupo -> { perguntaId, mensagens } (só em memória: ao reiniciar, pergunta de novo)
const historicoPendente = new Map();
// Resposta de escolha: só número da opção ou telefone
const RE_ESCOLHA = /^\s*\+?[\d\s().-]{1,20}\s*$/;

// Processa uma mensagem por vez, na ordem de chegada
let fila = Promise.resolve();
function enfileirar(tarefa) {
  fila = fila.then(tarefa).catch((e) => log('💥 Erro inesperado:', e));
}

const puppeteer = {
  headless: !config.mostrarNavegador,
  args: ['--no-sandbox', '--disable-dev-shm-usage'],
};
const navegador = acharNavegador();
if (navegador) puppeteer.executablePath = navegador;

/**
 * Ordem: chromePath do config -> Chrome que vem no pacote (pasta chrome/) ->
 * Chrome baixado pelo npm install -> Chrome ou Edge instalados no Windows.
 */
function acharNavegador() {
  const candidatos = [config.chromePath, path.join(RAIZ, 'chrome', 'chrome.exe')];
  try {
    candidatos.push(require('puppeteer').executablePath());
  } catch (e) {
    /* puppeteer sem Chrome baixado */
  }
  const pf = process.env['ProgramFiles'] || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  candidatos.push(
    path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
    path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe')
  );
  const achado = candidatos.find((c) => c && fs.existsSync(c));
  if (!achado) log('⚠️  Nenhum navegador encontrado. Instale o Google Chrome ou ajuste "chromePath" no config.json.');
  else if (config.debug) log('🌐 Navegador:', achado);
  return achado;
}

// A sessão do WhatsApp fica salva no perfil do Chrome em .sessao/session (mesma pasta que o
// LocalAuth usava). Não usamos o LocalAuth porque, desde a mudança do WhatsApp Web de
// 23/11/2026 (página /login/), ele impede o QR Code de aparecer na primeira conexão.
const PASTA_SESSAO = path.join(RAIZ, '.sessao', 'session');
puppeteer.userDataDir = PASTA_SESSAO;

const client = new Client({
  authStrategy: new NoAuth(),
  puppeteer,
  // Na 1ª abertura (perfil novo) o WhatsApp Web demora para carregar; o padrão de 30s é pouco
  authTimeoutMs: 120000,
});

client.on('qr', (qr) => {
  log('📱 Escaneie o QR Code abaixo com o WhatsApp (Aparelhos conectados > Conectar aparelho):');
  qrcode.generate(qr, { small: true });
});

client.on('authenticated', () => log('🔐 Autenticado'));
client.on('auth_failure', (m) => log('❌ Falha na autenticação:', m));

// LOGOUT = o WhatsApp desfez o vínculo deste computador (pelo celular ou pelo próprio WhatsApp).
// Depois dele a whatsapp-web.js limpa a página e mostra um QR Code novo SOZINHA. Antes o sistema
// reiniciava na hora, no meio dessa limpeza; a sessão morta ficava salva (o NoAuth não apaga nada)
// e cada reinício desconectava de novo, sem nunca mostrar o QR Code (bug de 02/12/2026).
// Agora: espera o QR Code. Se ele não vier em 90 s, apaga a sessão e reinicia.
let esperandoQrAposLogout = null;

client.on('qr', () => {
  if (esperandoQrAposLogout) clearTimeout(esperandoQrAposLogout);
  esperandoQrAposLogout = null;
});

async function apagarSessaoEReiniciar() {
  log('🔌 O QR Code não apareceu. Apagando a sessão antiga e reiniciando...');
  try {
    await comTimeout(client.destroy(), 20000, 'fechar o navegador');
  } catch (e) {
    /* o navegador já pode ter fechado */
  }
  try {
    fs.rmSync(PASTA_SESSAO, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
    log('📱 Sessão apagada. Ao reiniciar vai aparecer um NOVO QR Code: escaneie com o WhatsApp.');
  } catch (e) {
    log(`⚠️  Não consegui apagar a sessão (${e.message}). Feche o sistema, apague a pasta ".sessao" e abra de novo.`);
  }
  process.exit(1); // o iniciar.bat reinicia e mostra o QR Code
}

// Erro interno da biblioteca durante a limpeza pós-LOGOUT (ex.: "Execution context was destroyed")
// não pode derrubar o sistema enquanto ele espera o QR Code. Fora disso, mantém o comportamento
// padrão do Node: encerra e o iniciar.bat reinicia.
process.on('unhandledRejection', (erro) => {
  if (esperandoQrAposLogout) {
    log('⚠️  Erro interno durante a desconexão (ignorado, aguardando o QR Code):', erro?.message || erro);
    return;
  }
  log('💥 Erro inesperado:', erro?.stack || erro);
  process.exit(1);
});

client.on('disconnected', (motivo) => {
  if (motivo === 'LOGOUT') {
    if (esperandoQrAposLogout) return;
    log('🔌 O WhatsApp desconectou este computador (LOGOUT). Aguardando o novo QR Code para conectar de novo...');
    esperandoQrAposLogout = setTimeout(apagarSessaoEReiniciar, 90000);
    return;
  }
  log('🔌 Desconectado:', motivo, '— encerrando para reiniciar.');
  process.exit(1); // o iniciar.bat reinicia automaticamente
});

client.on('ready', () =>
  enfileirar(async () => {
    log('✅ WhatsApp conectado');
    await catalogo.obter();

    // A lista de conversas pode demorar alguns segundos para carregar após conectar
    let grupos = [];
    let escolha = null;
    for (let tentativa = 1; tentativa <= 6; tentativa++) {
      grupos = await listarGrupos(client);
      escolha = escolherGrupo(grupos, config.grupo);
      if (escolha.grupo || escolha.erro === 'duplicado') break;
      await new Promise((r) => setTimeout(r, 5000));
    }

    const lista = grupos.filter((g) => !g.somenteLeitura).map((g) => `  - ${g.nome}`).join('\n') || '  (nenhum)';
    if (!escolha.grupo) {
      log(`❌ ${explicarErroGrupo(escolha, config.grupo)} Ajuste "grupo" no config.json. Grupos disponíveis:\n${lista}`);
      process.exit(2);
    }
    grupoId = escolha.grupo.id;
    if (escolha.ignorados) log(`ℹ️  ${escolha.ignorados} grupo(s) antigo(s) "${config.grupo}" ignorado(s): somente leitura (você saiu ou foi removido).`);
    log(`👀 Monitorando o grupo de pedidos "${config.grupo}" (${grupoId})`);

    // Grupo Tratamento de Texto é opcional: sem ele, o sistema segue só com o de pedidos
    if (config.grupoTratamento) {
      const t = escolherGrupo(grupos, config.grupoTratamento);
      if (t.grupo) {
        grupoTratamentoId = t.grupo.id;
        if (t.ignorados) log(`ℹ️  ${t.ignorados} grupo(s) antigo(s) "${config.grupoTratamento}" ignorado(s): somente leitura.`);
        log(`👀 Monitorando o grupo de tratamento "${config.grupoTratamento}" (${grupoTratamentoId})`);
      } else {
        log(`⚠️  ${explicarErroGrupo(t, config.grupoTratamento)} Tratamento de texto DESLIGADO. Grupos disponíveis:\n${lista}`);
      }
    }

    for (const [id, nome] of [[grupoId, config.grupo], [grupoTratamentoId, config.grupoTratamento]]) {
      if (!id) continue;
      try {
        await processarHistorico(id, nome);
      } catch (e) {
        log(`⚠️  Não foi possível verificar mensagens antigas de "${nome}":`, e.message);
      }
    }
    log('🟢 Pronto. Aguardando pedidos...');
  })
);

// message_create dispara para mensagens de outros E para as enviadas por esta conta
client.on('message_create', (msg) => enfileirar(() => tratarMensagem(msg)));

/** Ao iniciar, trata mensagens que chegaram enquanto o sistema estava desligado. */
/**
 * Ao iniciar: mensagens antigas ainda não tratadas (na 1ª vez no grupo, ou que chegaram com o
 * sistema desligado) NÃO são mais conferidas sozinhas. O sistema pergunta no grupo se é para
 * reler (SIM) ou ignorar (NÃO). Enquanto ninguém responde, pedidos novos seguem normalmente.
 */
async function processarHistorico(id, nome) {
  const limite = config.historicoAoIniciar ?? 50;
  if (limite <= 0) return;
  const grupo = await comTimeout(client.getChatById(id), 60000, 'abrir o grupo');
  const mensagens = await comTimeout(grupo.fetchMessages({ limit: limite }), 60000, 'buscar mensagens antigas');

  const primeiraVez = registro.grupoNovo(id);
  if (primeiraVez) registro.marcarGrupo(id);

  const ehTratamento = id === grupoTratamentoId;
  let produtos = null;
  if (ehTratamento) produtos = await catalogo.obter().catch(() => null);
  const pareceNovo = (m) =>
    m.type === 'chat' &&
    !registro.jaProcessado(m.id._serialized) &&
    !enviadosPeloSistema.has(m.id._serialized) &&
    !(m.fromMe && M.ehMensagemDoSistema(m.body)) &&
    (ehTratamento ? !!produtos && T.interpretarTudo(m.body, produtos).length > 0 : !!parsePedido(m.body));

  const antigas = mensagens.filter(pareceNovo);
  // O resto (conversa, respostas, mensagens do sistema) só é marcado como visto
  mensagens.filter((m) => !antigas.includes(m)).forEach((m) => registro.marcarProcessado(m.id._serialized));
  if (!antigas.length) {
    if (primeiraVez) log(`ℹ️  Primeira vez no grupo "${nome}": nenhum pedido antigo para reler`);
    return;
  }

  const tipo = ehTratamento ? 'pedido(s) para montar' : 'pedido(s) para conferir';
  const lista = antigas.slice(-5).map((m) => {
    const hora = new Date(m.timestamp * 1000).toLocaleString('pt-BR', { day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit' });
    return `• ${hora} — ${String(m.body).split('\n')[0].slice(0, 40)}`;
  });
  const texto = [
    `❓ *Encontrei ${antigas.length} ${tipo} antigo(s) neste grupo*`,
    primeiraVez ? '_(primeira vez do sistema neste grupo)_' : '_(chegaram enquanto o sistema estava desligado)_',
    '',
    ...lista,
    ...(antigas.length > 5 ? [`• ... e mais ${antigas.length - 5}`] : []),
    '',
    '_Responda *SIM* para reler e tratar essas mensagens, ou *NÃO* para ignorar._',
  ].join('\n');

  try {
    await esperarAleatorio();
    const pergunta = await comTimeout(client.sendMessage(id, texto), 60000, 'perguntar sobre mensagens antigas');
    if (pergunta?.id) {
      enviadosPeloSistema.add(pergunta.id._serialized);
      registro.marcarProcessado(pergunta.id._serialized);
      historicoPendente.set(id, { perguntaId: pergunta.id.id, mensagens: antigas });
    }
    log(`❓ "${nome}": ${antigas.length} ${tipo} antigo(s). Perguntei no grupo se é para reler (SIM/NÃO).`);
  } catch (e) {
    log(`⚠️  "${nome}": não consegui perguntar sobre as mensagens antigas (${e.message}). Elas não foram tratadas.`);
  }
}

/** Resposta SIM/NÃO à pergunta das mensagens antigas. true = era essa resposta (já tratada). */
async function responderHistorico(msg, chatId) {
  const pend = historicoPendente.get(chatId);
  if (!pend) return false;
  const resposta = normalizar(msg.body).replace(/[!.]/g, '').trim();
  const sim = ['sim', 's', 'yes'].includes(resposta);
  const nao = ['nao', 'n', 'no'].includes(resposta);
  if (!sim && !nao) return false;
  const citada = await idCitado(msg);
  if (citada && citada !== pend.perguntaId) return false; // está respondendo outra pergunta

  historicoPendente.delete(chatId);
  registro.marcarProcessado(msg.id._serialized);
  if (nao) {
    pend.mensagens.forEach((m) => registro.marcarProcessado(m.id._serialized));
    await responderNoGrupo(msg, `🚫 Ok, ${pend.mensagens.length} mensagem(ns) antiga(s) ignorada(s).`, chatId);
    log(`🚫 Mensagens antigas ignoradas a pedido do grupo (${pend.mensagens.length})`);
    return true;
  }
  await responderNoGrupo(msg, `🔎 Ok, relendo ${pend.mensagens.length} mensagem(ns) antiga(s)...`, chatId);
  log(`🔎 Relendo ${pend.mensagens.length} mensagens antigas a pedido do grupo`);
  for (const m of pend.mensagens) await tratarMensagem(m);
  return true;
}

async function tratarMensagem(msg) {
  if (!grupoId) return;
  const chatId = msg.fromMe ? msg.to : msg.from;
  if (grupoTratamentoId && chatId === grupoTratamentoId) return tratarTexto(msg);
  if (chatId !== grupoId) return;

  const id = msg.id._serialized;
  if (config.debug) {
    log(`📨 Mensagem no grupo [${msg.type}] ${msg.fromMe ? '(minha) ' : ''}"${String(msg.body).split('\n')[0].slice(0, 60)}"`);
  }
  if (msg.type !== 'chat') return;
  if (enviadosPeloSistema.has(id) || registro.jaProcessado(id)) return;
  if (msg.fromMe && M.ehMensagemDoSistema(msg.body)) return; // resposta do próprio sistema
  if (await responderHistorico(msg, grupoId)) return; // SIM/NÃO sobre as mensagens antigas

  // Resposta a uma pergunta "para quem envio?" (número da opção ou telefone)
  if (RE_ESCOLHA.test(msg.body) && escolhasPendentes.size) {
    await tratarEscolha(msg);
    return;
  }

  const pedido = parsePedido(msg.body);
  if (!pedido) return; // conversa comum, não é pedido

  registro.marcarProcessado(id); // marca antes de agir: nunca envia o mesmo pedido 2x
  log(`📝 Pedido recebido: ${pedido.cliente} (${pedido.itens.length} itens)`);

  let produtos;
  try {
    produtos = await catalogo.obter();
  } catch (e) {
    log('❌ Erro ao ler a planilha:', e.message);
    await reagir(msg, '⚠️');
    await responderNoGrupo(msg, `⚠️ *Erro ao ler a planilha de produtos*\n\n• ${e.message}\n\n_Corrija a planilha e poste o pedido novamente._`);
    registro.anotar('FALHA', { cliente: pedido.cliente, itens: [], total: 0, erros: [] }, `Planilha: ${e.message}`);
    return;
  }

  const resultado = conferir(pedido, produtos, config);

  if (!resultado.ok) {
    log(`❌ Pedido de ${resultado.cliente} com divergências:\n   ${resultado.erros.join('\n   ')}`);
    await reagir(msg, '❌');
    await responderNoGrupo(msg, M.mensagemErroGrupo(resultado));
    registro.anotar('ERRO', resultado);
    return;
  }

  // Versão Gabriel: a conferência fica só no grupo, nada vai ao cliente final.
  // Só envia com "enviarAoCliente": true explícito no config.json (sem a opção = não envia).
  if (config.enviarAoCliente !== true) {
    await reagir(msg, '✅');
    await responderNoGrupo(msg, M.mensagemControleGrupo(resultado, null));
    registro.anotar('OK', resultado, 'Conferido (envio ao cliente desligado)');
    log(`✅ Pedido de ${resultado.cliente} conferido (envio ao cliente desligado)`);
    return;
  }

  let busca;
  try {
    busca = await resolverDestino(client, resultado.cliente, pedido.destino, config.prefixoPreferido ?? '55');
  } catch (e) {
    busca = { erro: `Falha ao consultar a agenda: ${e.message}`, opcoes: [] };
  }

  if (busca.contato) {
    await enviarPedido(msg, resultado, busca.contato);
    return;
  }

  // Não deu para decidir sozinho: pergunta no grupo
  log(`❓ ${busca.erro} — aguardando escolha no grupo`);
  await reagir(msg, '❓');
  const pergunta = await responderNoGrupo(
    msg,
    M.mensagemEscolhaGrupo(resultado, busca.erro, busca.opcoes ?? [], descreverContato)
  );
  if (pergunta?.id) {
    escolhasPendentes.set(pergunta.id.id, { original: msg, resultado, opcoes: busca.opcoes ?? [] });
  }
}

/** Envia o pedido conferido ao contato, reage ✅ e posta a cópia de controle. */
async function enviarPedido(msgOriginal, resultado, contato) {
  const texto = M.mensagemCliente(resultado, config);
  try {
    await esperarAleatorio();
    const enviada = await comTimeout(client.sendMessage(contato.id, texto), 60000, 'enviar ao cliente');
    if (enviada?.id) enviadosPeloSistema.add(enviada.id._serialized);
  } catch (e) {
    log('❌ Falha ao enviar ao cliente:', e.message);
    await reagir(msgOriginal, '⚠️');
    await responderNoGrupo(msgOriginal, M.mensagemFalhaEnvioGrupo(resultado, `Erro no envio: ${e.message}`));
    registro.anotar('NAO_ENVIADO', resultado, e.message);
    return false;
  }

  const destino = descreverContato(contato);
  await reagir(msgOriginal, '✅');
  await responderNoGrupo(msgOriginal, M.mensagemControleGrupo(resultado, destino));
  registro.anotar('OK', resultado, `Enviado para ${destino}`);
  log(`✅ Pedido de ${resultado.cliente} conferido e enviado para ${destino}`);
  return true;
}

/** ID da mensagem citada (respondida), ou null. */
async function idCitado(msg) {
  let citada = msg._data?.quotedStanzaID || null;
  if (!citada && msg.hasQuotedMsg) {
    try {
      citada = (await comTimeout(msg.getQuotedMessage(), 20000, 'ler mensagem citada'))?.id?.id ?? null;
    } catch (e) {
      log('⚠️  Não foi possível ler a mensagem citada:', e.message);
    }
  }
  return citada;
}

/** Trata a resposta do grupo a uma pergunta "para quem envio?". */
async function tratarEscolha(msg) {
  // Qual pergunta está sendo respondida? Pela mensagem citada; se não citou e só há uma, é ela.
  const citada = await idCitado(msg);
  let chave = citada && escolhasPendentes.has(citada) ? citada : null;
  if (!chave && !citada && escolhasPendentes.size === 1) chave = [...escolhasPendentes.keys()][0];
  if (!chave) {
    if (!citada && escolhasPendentes.size > 1) {
      await responderNoGrupo(msg, '❓ Há mais de um pedido aguardando escolha. *Responda citando* a pergunta do pedido certo.');
    }
    return; // número solto que não é resposta a uma pergunta
  }

  registro.marcarProcessado(msg.id._serialized);
  const pendente = escolhasPendentes.get(chave);
  const resposta = msg.body.trim();
  const digitos = resposta.replace(/\D/g, '');

  if (digitos === '0') {
    escolhasPendentes.delete(chave);
    await reagir(pendente.original, '🚫');
    await responderNoGrupo(msg, `🚫 Envio cancelado — ${pendente.resultado.cliente}`);
    registro.anotar('NAO_ENVIADO', pendente.resultado, 'Cancelado no grupo');
    return;
  }

  let contato = null;
  if (digitos.length <= 2) {
    contato = pendente.opcoes[Number(digitos) - 1] ?? null;
    if (!contato) {
      await responderNoGrupo(msg, `❓ Opção ${digitos} não existe. Responda com 1 a ${pendente.opcoes.length}, um telefone, ou 0 para cancelar.`);
      return;
    }
  } else {
    let r;
    try {
      r = await contatoPorNumero(client, resposta);
    } catch (e) {
      r = { erro: `Falha ao validar o número: ${e.message}` };
    }
    if (r.erro) {
      await responderNoGrupo(msg, `❓ ${r.erro}. Tente outro número ou responda 0 para cancelar.`);
      return;
    }
    contato = r.contato;
  }

  escolhasPendentes.delete(chave);
  await enviarPedido(pendente.original, pendente.resultado, contato);
}

// ---------- grupo Tratamento de Texto ----------

/** Mensagem no grupo Tratamento de Texto: resposta a uma pergunta ou pedido novo para montar. */
async function tratarTexto(msg) {
  const id = msg.id._serialized;
  if (msg.type !== 'chat') return;
  if (enviadosPeloSistema.has(id) || registro.jaProcessado(id)) return;
  // Confirmação/pergunta do próprio sistema: relida após reiniciar, viraria pedido repetido
  if (msg.fromMe && M.ehMensagemDoSistema(msg.body)) return;
  if (await responderHistorico(msg, grupoTratamentoId)) return; // SIM/NÃO sobre as mensagens antigas
  if (config.debug) log(`📨 Tratamento [${msg.fromMe ? 'minha' : 'colega'}] "${String(msg.body).split('\n')[0].slice(0, 60)}"`);

  // Resposta a uma pergunta? Pela citação; sem citação, só se houver uma pergunta aberta
  // e a mensagem for curta e não parecer um pedido novo.
  if (pendentesTratamento.size) {
    const citada = await idCitado(msg);
    let chave = citada && pendentesTratamento.has(citada) ? citada : null;
    const curta = !String(msg.body).trim().includes('\n') && !T.pareceItem(msg.body);
    if (!chave && !citada && pendentesTratamento.size === 1 && curta) chave = [...pendentesTratamento.keys()][0];
    if (chave) {
      registro.marcarProcessado(id);
      await responderTratamento(msg, chave);
      return;
    }
  }

  let produtos;
  try {
    produtos = await catalogo.obter();
  } catch (e) {
    registro.marcarProcessado(id);
    await reagir(msg, '⚠️');
    await responderNoGrupo(msg, `⚠️ *Erro ao ler a planilha de produtos*\n\n• ${e.message}`, grupoTratamentoId);
    return;
  }

  let contatos = null;
  try {
    contatos = (await listarContatos(client)).map((c) => c.nome).filter(Boolean);
  } catch (e) {
    log('⚠️  Não foi possível ler a agenda:', e.message);
  }

  const rascunhos = T.interpretarTudo(msg.body, produtos, { aprendidos: registro.apelidos, contatos });
  if (!rascunhos.length) return; // conversa comum, sem itens
  registro.marcarProcessado(id);
  log(`🧹 Tratamento: ${rascunhos.length} pedido(s) para montar`);
  await avancarTratamento({ original: msg, rascunhos });
}

/** Faz a próxima pergunta pendente ou, se não houver, monta e posta os pedidos no grupo Pedidos. */
async function avancarTratamento(estado) {
  for (const r of estado.rascunhos) {
    const pend = T.proximaPendencia(r);
    if (!pend) continue;
    const pergunta = await responderNoGrupo(estado.original, M.mensagemPerguntaTratamento(r, pend), grupoTratamentoId);
    if (pergunta?.id) pendentesTratamento.set(pergunta.id.id, { ...estado, r, pend });
    await reagir(estado.original, '❓');
    log(`❓ Tratamento: pergunta de ${pend.tipo} no grupo`);
    return;
  }

  const produtos = await catalogo.obter();
  const pedidos = estado.rascunhos.flatMap((r) => T.montarPedidos(r, produtos));
  if (!pedidos.length) {
    await reagir(estado.original, '🚫');
    await responderNoGrupo(estado.original, '🚫 Nada para enviar: todos os itens foram retirados.', grupoTratamentoId);
    return;
  }

  const postados = [];
  for (const p of pedidos) {
    try {
      await esperarAleatorio();
      // NÃO entra em enviadosPeloSistema: a conferência do grupo Pedidos precisa ler esta mensagem
      const enviada = await comTimeout(client.sendMessage(grupoId, p.texto), 60000, 'postar no grupo Pedidos');
      postados.push(p);
      if (enviada) enfileirar(() => tratarMensagem(enviada));
    } catch (e) {
      log('❌ Falha ao postar no grupo Pedidos:', e.message);
      await responderNoGrupo(estado.original, `⚠️ Não consegui postar o pedido de ${p.cliente} no grupo Pedidos: ${e.message}`, grupoTratamentoId);
    }
  }
  if (!postados.length) return;

  const ignoradas = estado.rascunhos.flatMap((r) => r.ignoradas);
  await reagir(estado.original, '✅');
  await responderNoGrupo(estado.original, M.mensagemConfirmacaoTratamento(postados, ignoradas), grupoTratamentoId);
  log(`➡️  Tratamento: ${postados.length} pedido(s) postado(s) no grupo Pedidos (${postados.map((p) => p.cliente).join(', ')})`);
}

/** Aplica a resposta do colega e continua (próxima pergunta ou envio). */
async function responderTratamento(msg, chave) {
  const estado = pendentesTratamento.get(chave);
  const produtos = await catalogo.obter();
  const res = T.aplicarResposta(estado.r, estado.pend, msg.body, produtos, registro.apelidos);
  if (!res.ok) {
    await responderNoGrupo(msg, `❓ ${res.erro}`, grupoTratamentoId);
    return; // pergunta continua aberta
  }
  pendentesTratamento.delete(chave);
  if (res.apelido) {
    registro.salvarApelido(res.apelido.termo, res.apelido.nome);
    log(`🧠 Aprendido: "${res.apelido.termo}" = ${res.apelido.nome}`);
  }
  await avancarTratamento({ original: estado.original, rascunhos: estado.rascunhos });
}

async function reagir(msg, emoji) {
  try {
    await esperarAleatorio(400, 1000);
    await comTimeout(msg.react(emoji), 30000, 'reagir');
  } catch (e) {
    log(`⚠️  Não foi possível reagir com ${emoji}:`, e.message);
  }
}

async function responderNoGrupo(msg, texto, chatId = grupoId) {
  try {
    await esperarAleatorio();
    const enviada = await comTimeout(msg.reply(texto, chatId), 60000, 'responder no grupo');
    if (enviada?.id) {
      enviadosPeloSistema.add(enviada.id._serialized);
      registro.marcarProcessado(enviada.id._serialized); // em disco: não relê após reiniciar
    }
    return enviada;
  } catch (e) {
    log('⚠️  Não foi possível responder no grupo:', e.message);
    return null;
  }
}

process.on('SIGINT', async () => {
  log('👋 Encerrando...');
  try {
    await client.destroy();
  } finally {
    process.exit(0);
  }
});

// ---------- licença (Firebase) ----------

const licenca = criarLicenca({ raiz: RAIZ });

async function encerrarPorLicenca(motivo) {
  log(`🔒 ${motivo}`);
  log('🔒 Sistema parado: acesso não liberado.');
  try {
    await comTimeout(client.destroy(), 15000, 'fechar o WhatsApp');
  } catch (e) {
    /* já estava fechado */
  }
  process.exit(CODIGO_SAIDA_BLOQUEADO); // o iniciar.bat NÃO reinicia com este código
}

async function iniciar() {
  log('🚀 Iniciando Domínio do Chefe...');
  const r = await licenca.verificarSessao();
  if (!r.ok) return encerrarPorLicenca(r.motivo);
  if (r.aviso) log(`⚠️  ${r.aviso}`);
  log(`🔓 Licença ativa (usuário ${r.usuario})`);

  // Reconfere periodicamente: bloqueio feito no Firebase para o sistema em até 30 min
  setInterval(
    () =>
      licenca
        .verificarSessao()
        .then((v) => {
          if (!v.ok) return encerrarPorLicenca(v.motivo);
          if (v.aviso) log(`⚠️  ${v.aviso}`);
        })
        .catch((e) => log('⚠️  Erro ao verificar a licença:', e.message)),
    INTERVALO_VERIFICACAO_MS
  );

  client.initialize();
}

iniciar();
