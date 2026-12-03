const { test } = require('node:test');
const assert = require('node:assert');
const os = require('os');
const path = require('path');
const fs = require('fs');

const { parsePedido } = require('../src/parser');
const { conferir } = require('../src/conferencia');
const { lerPlanilha } = require('../src/catalogo');
const { paraCentavos, formatarReais } = require('../src/util');
const M = require('../src/mensagens');
const { criar } = require('../scripts/criar-planilha-exemplo');

const config = {
  toleranciaCentavos: 0,
  exigirTotal: false,
  mensagemCliente: 'Olá, {cliente}!\n\n{itens}\n\nTotal: {total}',
  modeloItem: '{qtd}x {nome} — {valor}', // modelo antigo continua funcionando
};

let produtos;
test('carrega planilha exemplo', async () => {
  const arq = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ddc-')), 'p.xlsx');
  await criar(arq);
  ({ produtos } = await lerPlanilha(arq));
  assert.strictEqual(produtos.size, 5);
  assert.deepStrictEqual(produtos.get('2121'), { codigo: '2121', nome: 'Alface', preco: 4000, apartirDe: null, deExclusivo: false, ate: null, apelidos: ['alface crespa'] });
  assert.strictEqual(produtos.get('3030').preco, 525);
  assert.strictEqual(produtos.get('4020').apartirDe, 50);
});

test('quantidade com qualquer unidade (o que vale é o número)', () => {
  const casos = [
    ['5g - Alface - COD:2121 - R$200', 5, 'g'],
    ['10 m - Alface - COD:2121 - R$400', 10, 'm'],
    ['1,5kg - Alface - COD:2121 - R$60', 1.5, 'kg'],
    ['2x - Alface - COD:2121 - R$80', 2, 'x'],
    ['3 - Alface - COD:2121 - R$120', 3, 'x'],
    ['2 Alface COD:2121 R$80', 2, 'x'],
  ];
  for (const [linha, qtd, un] of casos) {
    const p = parsePedido(`Cliente: Ana\n${linha}`);
    assert.deepStrictEqual(p.erros, [], linha);
    assert.strictEqual(p.itens[0].quantidade, qtd, linha);
    assert.strictEqual(p.itens[0].unidade, un, linha);
    assert.ok(conferir(p, produtos, config).ok, linha);
  }
  const r = conferir(parsePedido('Cliente: Ana\n5g - Alface - COD:2121 - R$200'), produtos, config);
  assert.match(M.mensagemCliente(r, config), /^5g Alface — R\$ 200,00$/m);
  assert.match(M.mensagemControleGrupo(r, 'Ana'), /5g Alface/);
});

test('linha Entrega é aceita e aparece no resumo do grupo', () => {
  const p = parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$80\nEntrega: Station Place1');
  assert.deepStrictEqual(p.erros, []);
  const r = conferir(p, produtos, config);
  assert.ok(r.ok);
  assert.match(M.mensagemControleGrupo(r, 'Ana'), /Entrega: Station Place1/);
});

test('faixas de preço: COD da faixa certa passa, da faixa errada é apontado', () => {
  assert.ok(conferir(parsePedido('Cliente: Ana\n10g - Produto X - COD:4010 - R$800'), produtos, config).ok);
  assert.ok(conferir(parsePedido('Cliente: Ana\n60g - Produto X - COD:4020 - R$4.200'), produtos, config).ok);
  const r = conferir(parsePedido('Cliente: Ana\n60g - Produto X - COD:4010 - R$4.800'), produtos, config);
  assert.strictEqual(r.ok, false);
  assert.match(r.erros[0], /60g de Produto X é da faixa COD 4020 \(R\$ 70,00 un\.\), mas o pedido usou COD 4010/);
});

test('valores em reais', () => {
  assert.strictEqual(paraCentavos('R$80'), 8000);
  assert.strictEqual(paraCentavos('R$ 1.234,56'), 123456);
  assert.strictEqual(paraCentavos('22,5'), 2250);
  assert.strictEqual(paraCentavos('80.50'), 8050);
  assert.strictEqual(paraCentavos('1.234'), 123400);
  assert.strictEqual(paraCentavos('abc'), null);
  assert.strictEqual(formatarReais(123456), 'R$ 1.234,56');
});

test('mensagem comum não é pedido', () => {
  assert.strictEqual(parsePedido('Bom dia pessoal'), null);
  assert.strictEqual(parsePedido('✅ *Conferido e enviado para Gustavo*\n...'), null);
});

test('pedido correto (exemplo do usuário)', () => {
  const p = parsePedido('Cliente : Gustavo\nPedido\n2x - Alface - COD:2121 - R$80');
  assert.strictEqual(p.cliente, 'Gustavo');
  const r = conferir(p, produtos, config);
  assert.ok(r.ok, r.erros.join());
  assert.strictEqual(r.total, 8000);

  const texto = M.mensagemCliente(r, config);
  assert.match(texto, /2x Alface — R\$ 80,00/);
  assert.doesNotMatch(texto, /2121/, 'código não pode ir para o cliente');
});

test('pedido com vários itens, total e formatação do WhatsApp', () => {
  const p = parsePedido(
    '*Cliente: Gustavo*\n*Pedido*\n2x - Alface - COD:2121 - R$80,00\n3x - COD: 1010 - R$ 22,50\n1,5x - Cebola - COD 3030 - R$7,88\n*Total: R$ 110,38*'
  );
  const r = conferir(p, produtos, config);
  assert.ok(r.ok, r.erros.join());
  assert.strictEqual(r.total, 11038);
});

test('valor errado na linha', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$70'), produtos, config);
  assert.strictEqual(r.ok, false);
  assert.match(r.erros[0], /informado R\$ 70,00, correto R\$ 80,00/);
});

test('código inexistente', () => {
  const r = conferir(parsePedido('Cliente: Ana\n1x - Banana - COD:9999 - R$5'), produtos, config);
  assert.strictEqual(r.ok, false);
  assert.match(r.erros[0], /COD 9999 não existe/);
});

test('total errado', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$80\nTotal: R$90'), produtos, config);
  assert.strictEqual(r.ok, false);
  assert.match(r.erros[0], /Total informado R\$ 90,00/);
});

test('linha fora do padrão e item sem COD', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - R$80\nentregar cedo'), produtos, config);
  assert.strictEqual(r.ok, false);
  assert.match(r.erros.join('\n'), /COD ausente/);
  assert.match(r.erros.join('\n'), /Linha não reconhecida: "entregar cedo"/);
});

test('total obrigatório quando configurado', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$80'), produtos, { ...config, exigirTotal: true });
  assert.strictEqual(r.ok, false);
});

test('mensagens do grupo nunca são lidas como pedido', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$70'), produtos, config);
  assert.strictEqual(parsePedido(M.mensagemErroGrupo(r)), null);
  assert.strictEqual(parsePedido(M.mensagemControleGrupo(r, 'x')), null);
  assert.strictEqual(parsePedido(M.mensagemFalhaEnvioGrupo(r, 'x')), null);
});

test('3.0.2: chave Pix não vai mais ao cliente (inclusive com modelo antigo)', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$80,00'), produtos, config);
  const antigo = { ...config, chavePix: 'minha-chave', mensagemCliente: 'Olá, {cliente}!\n\n{itens}\n\n*Total: {total}*\n\nPara pagamento, use a chave Pix abaixo:\n{pix}' };
  const msg = M.mensagemCliente(r, antigo);
  assert.doesNotMatch(msg, /pix|minha-chave/i);
  assert.match(msg, /\*Total: R\$ 80,00\*$/);
});

test('3.0.2: "Enviado para" não mostra o ID interno do WhatsApp (@lid) como telefone', () => {
  const { descreverContato } = require('../src/contatos');
  assert.strictEqual(descreverContato({ nome: 'VB', id: '141278687850529@lid', numero: '141278687850529', telefone: null }), 'VB');
  assert.strictEqual(
    descreverContato({ nome: 'De Di Novo', id: '5511987930016@c.us', numero: '5511987930016', telefone: '5511987930016' }),
    'De Di Novo (+55 11 98793-0016)'
  );
  // número digitado no grupo: mostra o telefone digitado, mesmo que o WhatsApp devolva um @lid
  assert.strictEqual(descreverContato({ nome: '+55 11 98793-0016', id: '141278687850529@lid', numero: '141278687850529', telefone: '5511987930016' }), '+55 11 98793-0016');
  const escolha = M.mensagemEscolhaGrupo({ cliente: 'VB' }, 'Há 2', [{ nome: 'VB', id: '1@lid', numero: '141278687850529', telefone: null }], descreverContato);
  assert.doesNotMatch(escolha, /141278687850529/);
});

test('3.1.0-gabriel: com envio ao cliente desligado, a mensagem do grupo não tem "Enviado para"', () => {
  const r = conferir(parsePedido('Cliente: Ana\n2x - Alface - COD:2121 - R$80,00'), produtos, config);
  const semEnvio = M.mensagemControleGrupo(r, null);
  assert.doesNotMatch(semEnvio, /Enviado para/);
  assert.match(semEnvio, /Pedido conferido — valores corretos\*\nCliente: Ana\n/);
  assert.match(M.mensagemControleGrupo(r, 'Ana (+55 11 99999-0000)'), /Enviado para: Ana/);
  assert.ok(M.ehMensagemDoSistema(semEnvio));
});
