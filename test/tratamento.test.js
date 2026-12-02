const { test } = require('node:test');
const assert = require('node:assert');

const T = require('../src/tratamento');
const { parsePedido } = require('../src/parser');
const { conferir } = require('../src/conferencia');

// Planilha de teste com faixas de preço (mesmo Nome, COD diferente, coluna "A partir de")
function planilha(linhas) {
  return new Map(
    linhas.map(([codigo, nome, preco, apartirDe = null, apelidos = []]) => [
      codigo,
      { codigo, nome, preco: Math.round(preco * 100), apartirDe, apelidos },
    ])
  );
}
const produtos = planilha([
  ['A1', 'ItemA', 75],
  ['B1', 'ItemB', 73, 0],
  ['B2', 'ItemB', 70, 5],
  ['C1', 'ItemC', 60, 0],
  ['C2', 'ItemC', 50, 10],
  ['D1', 'ItemD', 27, 0],
  ['D2', 'ItemD', 23, 50],
  ['D3', 'ItemD', 21, 80],
  ['E1', 'ItemE', 23],
  ['F1', 'ItemF', 25],
  ['G1', 'ItemG', 73],
  ['2121', 'Alface', 40, null, ['alface crespa']],
  ['1010', 'Tomate', 7.5],
]);

/** Interpreta, exige que não haja pendências, monta e confere no formato do grupo Pedidos. */
function montar(texto, opts) {
  const rs = T.interpretarTudo(texto, produtos, opts);
  for (const r of rs) assert.strictEqual(T.proximaPendencia(r), null, JSON.stringify(T.proximaPendencia(r)));
  const pedidos = rs.flatMap((r) => T.montarPedidos(r, produtos));
  for (const p of pedidos) {
    const conf = conferir(parsePedido(p.texto), produtos, {});
    assert.ok(conf.ok, `${p.texto}\n-> ${conf.erros.join(' | ')}`);
    p.conferido = conf;
  }
  return pedidos;
}

test('exemplo 1: SUMMARY + valor por grama + total com conta + pickup', () => {
  const [p] = montar(
    'SUMMARY XKTP\n\n1g ItemA - 75\n8g ItemB - 70\n10g ItemC - 50\n50g ItemD - 23\n5g ItemE\n\ntotal : 75+560+500+1150+115=2.400\n\npickup/station'
  );
  assert.strictEqual(p.cliente, 'XKTP');
  assert.match(p.texto, /8g - ItemB - COD:B2 - R\$ 560,00/);
  assert.match(p.texto, /10g - ItemC - COD:C2 - R\$ 500,00/);
  assert.match(p.texto, /50g - ItemD - COD:D2 - R\$ 1\.150,00/);
  assert.match(p.texto, /5g - ItemE - COD:E1 - R\$ 115,00/);
  assert.match(p.texto, /Entrega: pickup\/station/);
  assert.match(p.texto, /Total: R\$ 2\.400,00/);
});

test('exemplo 2: Alias + Order + total em $', () => {
  const [p] = montar('Alias: Person1\n\nOrder:\n\n1g ItemF\n\nTotal: 25$');
  assert.strictEqual(p.cliente, 'Person1');
  assert.strictEqual(p.conferido.total, 2500);
});

test('exemplo 3: nome solto na 1ª linha, sem valores', () => {
  const [p] = montar('Person2\n\n11g ItemA');
  assert.strictEqual(p.cliente, 'Person2');
  assert.match(p.texto, /11g - ItemA - COD:A1 - R\$ 825,00/);
});

test('exemplo 4: valor da linha, cliente e local no fim', () => {
  const [p] = montar('10g ItemD - 270,00\n3g ItemB - 219,00\n3g ItemG - 219,00\n\nTotal R$ 708,00\n\nPerson3\nStation Place1');
  assert.strictEqual(p.cliente, 'Person3');
  assert.match(p.texto, /10g - ItemD - COD:D1 - R\$ 270,00/);
  assert.match(p.texto, /3g - ItemB - COD:B1 - R\$ 219,00/);
  assert.match(p.texto, /Entrega: Station Place1/);
});

test('exemplo 5: ruído, alias, "order:24g of", value e delivery', () => {
  const r = T.interpretarTudo('nice nice\nalias Person4\norder:24g of ItemD\nvalue: 648\ndelivery: Station Place2', produtos)[0];
  assert.deepStrictEqual(r.ignoradas, ['nice nice']);
  const [p] = T.montarPedidos(r, produtos);
  assert.strictEqual(p.cliente, 'Person4');
  assert.match(p.texto, /24g - ItemD - COD:D1 - R\$ 648,00/);
  assert.match(p.texto, /Entrega: Station Place2/);
});

test('exemplo 6: Summary sozinho, valor por grama sem traço, faixa de 80g', () => {
  const [p] = montar('Summary\nAlias Person5\n\n80g ItemD 21,00\n4g ItemC 60,00\n\nTotal: 1.920,00');
  assert.match(p.texto, /80g - ItemD - COD:D3 - R\$ 1\.680,00/);
  assert.match(p.texto, /4g - ItemC - COD:C1 - R\$ 240,00/);
});

test('colagem de várias mensagens do WhatsApp vira vários pedidos', () => {
  const texto =
    '[21:37, 24/11/2026] +55 11 90000-0000: Alias: Person1\n\nOrder:\n\n1g ItemF\n\nTotal: 25$\n' +
    '[21:37, 24/11/2026] +55 11 90000-0000: Person2\n\n11g ItemA\n' +
    '[21:38, 24/11/2026] +55 11 90000-0000: nice nice';
  const pedidos = montar(texto);
  assert.deepStrictEqual(pedidos.map((p) => p.cliente), ['Person1', 'Person2']);
});

test('um cliente por linha ("para") e erro de digitação no produto', () => {
  const pedidos = montar('1 alface para o colega Y\n3 toamte pra a ciclana');
  assert.deepStrictEqual(pedidos.map((p) => p.cliente), ['colega Y', 'ciclana']);
  assert.match(pedidos[0].texto, /1x - Alface - COD:2121 - R\$ 40,00/);
  assert.match(pedidos[1].texto, /3x - Tomate - COD:1010 - R\$ 22,50/);
});

test('sem cliente -> pergunta; resposta resolve', () => {
  const [r] = T.interpretarTudo('2 alface\n3 tomate', produtos);
  const pend = T.proximaPendencia(r);
  assert.strictEqual(pend.tipo, 'cliente');
  assert.ok(T.aplicarResposta(r, pend, 'Maria Souza', produtos).ok);
  assert.strictEqual(T.proximaPendencia(r), null);
  assert.strictEqual(T.montarPedidos(r, produtos)[0].cliente, 'Maria Souza');
});

test('vários nomes soltos -> agenda desempata', () => {
  const [r] = T.interpretarTudo('oi tudo bem\nAna Paula\n2 alface', produtos, { contatos: ['Ana Paula', 'Zé'] });
  assert.strictEqual(r.clienteGeral, 'Ana Paula');
});

test('produto desconhecido -> pergunta; resposta vira apelido', () => {
  const [r] = T.interpretarTudo('Cliente: Ana\n2 verdinha', produtos);
  const pend = T.proximaPendencia(r);
  assert.strictEqual(pend.tipo, 'produto');
  const res = T.aplicarResposta(r, pend, '2121', produtos);
  assert.ok(res.ok);
  assert.deepStrictEqual(res.apelido, { termo: 'verdinha', nome: 'Alface' });
  // Da próxima vez, o apelido aprendido resolve sozinho
  const [r2] = T.interpretarTudo('Cliente: Ana\n2 verdinhas', produtos, { aprendidos: { verdinha: 'Alface' } });
  assert.strictEqual(T.proximaPendencia(r2), null);
});

test('produto ambíguo -> opções numeradas', () => {
  const p2 = planilha([
    ['3001', 'Alface Crespa', 5],
    ['3002', 'Alface Roxa', 6],
  ]);
  const [r] = T.interpretarTudo('Cliente: Ana\n2 alface roxa\n1 alface\n1 alfaçe crespa', p2);
  assert.strictEqual(r.itens[0].grupo.nome, 'Alface Roxa');
  assert.strictEqual(r.itens[2].grupo.nome, 'Alface Crespa');
  const pend = T.proximaPendencia(r);
  assert.strictEqual(pend.tipo, 'produto');
  assert.strictEqual(pend.opcoes.length, 2);
  assert.ok(T.aplicarResposta(r, pend, '2', p2).ok);
  assert.strictEqual(r.itens[1].grupo.nome, 'Alface Roxa');
  assert.strictEqual(T.proximaPendencia(r), null);
});

test('item removido com 0 e mensagem comum não vira pedido', () => {
  const [r] = T.interpretarTudo('Cliente: Ana\n2 alface\n1 xyzabc', produtos);
  assert.ok(T.aplicarResposta(r, T.proximaPendencia(r), '0', produtos).ok);
  assert.strictEqual(T.montarPedidos(r, produtos)[0].texto.includes('xyz'), false);
  assert.deepStrictEqual(T.interpretarTudo('bom dia pessoal', produtos), []);
});

test('respostas curtas não parecem item; itens parecem', () => {
  assert.strictEqual(T.pareceItem('2'), false);
  assert.strictEqual(T.pareceItem('5g'), false);
  assert.strictEqual(T.pareceItem('Ana Paula'), false);
  assert.strictEqual(T.pareceItem('3 tomate para Ana'), true);
});

// ---------- mensagens reais (24/11/2026) ----------

// Igual à produtos.xlsx: faixas escritas como texto ("<50 g", "≥50 e <100 g")
const { lerFaixa } = require('../src/catalogo');
const real = new Map(
  [
    ['2121', 'Alface', 40, ''],
    ['1010', 'Tomate', 75, ''],
    ['3030', 'Cebola', 525, ''],
    ['4010', 'Produto X', 75, '<50 g'],
    ['4020', 'Produto X', 70, '≥50 e <100 g'],
  ].map(([codigo, nome, preco, faixa]) => [codigo, { codigo, nome, preco: preco * 100, ...lerFaixa(faixa), apelidos: [] }])
);

/** Interpreta sem pendências, monta e confere. Devolve { texto, conf } do único pedido. */
function montarReal(texto) {
  const rs = T.interpretarTudo(texto, real);
  assert.strictEqual(rs.length, 1, 'esperava 1 pedido');
  assert.strictEqual(T.proximaPendencia(rs[0]), null, JSON.stringify(T.proximaPendencia(rs[0])));
  const [p] = T.montarPedidos(rs[0], real);
  return { texto: p.texto, conf: conferir(parsePedido(p.texto), real, {}) };
}

test('faixa escrita como texto na planilha', () => {
  assert.deepStrictEqual(lerFaixa('<50 g'), { apartirDe: 0, deExclusivo: false, ate: { valor: 50, inclusivo: false } });
  assert.deepStrictEqual(lerFaixa('≥50 e <100 g'), { apartirDe: 50, deExclusivo: false, ate: { valor: 100, inclusivo: false } });
  assert.deepStrictEqual(lerFaixa('50 a 99'), { apartirDe: 50, deExclusivo: false, ate: { valor: 99, inclusivo: true } });
  assert.deepStrictEqual(lerFaixa('até 49'), { apartirDe: 0, deExclusivo: false, ate: { valor: 49, inclusivo: true } });
  assert.deepStrictEqual(lerFaixa('50+'), { apartirDe: 50, deExclusivo: false, ate: null });
  assert.deepStrictEqual(lerFaixa(50), { apartirDe: 50, deExclusivo: false, ate: null });
  assert.deepStrictEqual(lerFaixa(''), { apartirDe: null, deExclusivo: false, ate: null });
  assert.strictEqual(lerFaixa('abc'), null);
  // 60g cai na 2ª faixa; 120g fica fora de todas
  assert.match(montarReal('Vulgo: Ana\n60g Produto X').texto, /COD:4020 - R\$ 4\.200,00/);
  assert.match(conferir(parsePedido('Cliente: Ana\n120g - Produto X - COD:4020 - R$8.400'), real, {}).erros[0], /fora das faixas/);
});

test('real 1: saudação ignorada, produto = valor sem quantidade, frete Motoca', () => {
  const { texto, conf } = montarReal(
    'Salve chefe bom dia!!\nIrmão vou adiantar o resumo, pra derrepente já liberar hoje, dentro do possível\n\nVenec\nAlface = R$40,00\nTomate = R$ 75,00\nMotoca = 70,00\nTotal 185,00'
  );
  assert.match(texto, /^Cliente: Venec/);
  assert.match(texto, /1x - Alface - COD:2121 - R\$ 40,00/);
  assert.match(texto, /Entrega: Motoca\nFrete: R\$ 70,00\nTotal: R\$ 185,00/);
  assert.ok(conf.ok, conf.erros.join(' | '));
  assert.strictEqual(conf.frete, 7000);
});

test('real 2: RESUMO + nome com emoji + Retirada', () => {
  const { texto, conf } = montarReal('RESUMO\nINK ✅\n2x Tomate\n2x Cebola\n1x Produto X\n\nRetirada');
  assert.match(texto, /^Cliente: INK\n/);
  assert.match(texto, /1x - Produto X - COD:4010/);
  assert.match(texto, /Entrega: Retirada/);
  assert.ok(conf.ok);
});

test('real 3: tudo numa linha (Vulgo cond$  10g Produto X.  Total)', () => {
  for (const msg of ['Resumo:\n\nVulgo cond$  10g Produto X.  Total R$ 750,00', 'Vulgo cond$ 10g Produto X. Total R$ 750,00']) {
    const { texto, conf } = montarReal(msg);
    assert.match(texto, /^Cliente: cond\$\n/);
    assert.match(texto, /10g - Produto X - COD:4010 - R\$ 750,00/);
    assert.ok(conf.ok);
  }
});

test('real 4 e 8: preço diferente da planilha é apontado na conferência', () => {
  const m4 = montarReal('Resumo:\n\nVeríticos\n\n20g Produto X = R$ 1.400,00\n\nTotal: R$ 1.400,00');
  assert.match(m4.texto, /^Cliente: Veríticos/);
  assert.match(m4.conf.erros[0], /correto R\$ 1\.500,00/);
  const m8 = montarReal('resumo\nvulgo:gusta\npedido\n\n28g Produto X >>>> R$ 1.960,00\n6g Cebola >>>> R$ 3.150,00\n\ntotal: R$ 5.110,00');
  assert.match(m8.texto, /^Cliente: gusta/);
  assert.match(m8.texto, /6g - Cebola - COD:3030 - R\$ 3\.150,00/);
  assert.match(m8.conf.erros[0], /28g Produto X: informado R\$ 1\.960,00, correto R\$ 2\.100,00/);
});

test('real 5, 6, 9, 10: Resumo Nome, Vulgo: Nome, pedido: ... de, Pix ignorado', () => {
  const casos = [
    ['Resumo Peach\n\n20g - Tomate\n\nTotal: R$ 1.500,00', 'Peach'],
    ['Vulgo: sgobi\n\n5g Produto X = R$ 375,00\n\nTotal: R$ 375,00', 'sgobi'],
    ['vulgo:manu\npedido: 15g de Produto X\nvalor: R$ 1.125,00\nentrega: estação lapa', 'manu'],
    ['VB\n\n4g Produto X - R$ 300,00\n\nTotal R$ 300,00\nPix', 'VB'],
  ];
  for (const [msg, cliente] of casos) {
    const { texto, conf } = montarReal(msg);
    assert.match(texto, new RegExp(`^Cliente: ${cliente}\n`));
    assert.ok(conf.ok, `${texto}\n-> ${conf.erros.join(' | ')}`);
  }
  assert.match(montarReal(casos[2][0]).texto, /Entrega: estação lapa/);
});

test('real 7: FRETE com endereço e "total ... + frete"', () => {
  const { texto, conf } = montarReal(
    'Vulgo: Tazz\n20g Tomate: R$ 1.500,00\n5g Produto X: R$ 375,00\n2g Cebola: R$ 1.050,00\n\nFRETE: Motoca (Rua guiará 325)\n\ntotal R$ 2.925,00 + frete'
  );
  assert.match(texto, /Entrega: Motoca \(Rua guiará 325\)/);
  assert.doesNotMatch(texto, /Frete:/); // valor do frete não informado
  assert.match(texto, /Total: R\$ 2\.925,00/);
  assert.ok(conf.ok);
  // Com o valor do frete informado, o total passa a incluí-lo
  const com = montarReal('Vulgo: Tazz\n20g Tomate: R$ 1.500,00\nFrete: R$ 20,00\ntotal R$ 1.500,00 + frete');
  assert.match(com.texto, /Frete: R\$ 20,00\nTotal: R\$ 1\.520,00/);
  assert.ok(com.conf.ok);
});

test('real 11: VULGO e FORMA DE ENTREGA com o valor na linha de baixo / sem dois-pontos, quantidade depois do nome', () => {
  const { texto, conf } = montarReal(
    'VULGO\nKelvão\n\nPEDIDO\nCebola 1g - R$ 525,00\nTomate 2g − R$ 150,00\n\nVALOR TOTAL R$ 675,00\nFORMA DE ENTREGA Lapa'
  );
  assert.match(texto, /^Cliente: Kelvão\n/);
  assert.match(texto, /1g - Cebola - COD:3030 - R\$ 525,00\n2g - Tomate - COD:1010 - R\$ 150,00/);
  assert.match(texto, /Entrega: Lapa\n/);
  assert.ok(conf.ok);
  // Rótulo de entrega sozinho na linha
  assert.match(montarReal('Vulgo: Ana\n2x Tomate\nFORMA DE ENTREGA\nLapa').texto, /Entrega: Lapa/);
});

// ---------- bug de 25/11/2026: confirmação relida após reiniciar virava pedido repetido ----------

test('mensagens do próprio sistema são reconhecidas (e pedidos normais não)', () => {
  const M = require('../src/mensagens');
  const conf = M.mensagemConfirmacaoTratamento([{ texto: 'Cliente: Ana\nPedido\n4g - Produto X - COD:4010 - R$ 300,00' }]);
  assert.ok(M.ehMensagemDoSistema(conf));
  const pergunta = M.mensagemPerguntaTratamento(
    { itens: [{ termo: 'xyz', linha: '1 xyz', opcoes: [] }] },
    { tipo: 'produto', i: 0, opcoes: [] }
  );
  assert.ok(M.ehMensagemDoSistema(pergunta));
  assert.ok(M.ehMensagemDoSistema(M.mensagemErroGrupo({ cliente: 'Ana', erros: ['x'] })));
  assert.ok(M.ehMensagemDoSistema('🚫 Nada para enviar: todos os itens foram retirados.'));
  for (const pedido of ['Cliente: Ana\n2x - Alface - COD:2121 - R$80', 'Vulgo: Ana\n2 alface', 'RESUMO\nINK ✅\n2x Tomate']) {
    assert.strictEqual(M.ehMensagemDoSistema(pedido), false, pedido);
  }
});

test('faixas com <= e > (planilha de 26/11/2026): a divisa fica na faixa de cima da lista', () => {
  const { faixaPara } = require('../src/catalogo');
  const cel = [['F1', '<=5g', 28], ['F2', '>5g <=10g', 27], ['F3', '>10 <= 50g', 26], ['F4', '>50 <=100g', 23]];
  const p = new Map(cel.map(([c, faixa, preco]) => [c, { codigo: c, nome: 'Produto Y', preco: preco * 100, ...lerFaixa(faixa), apelidos: [] }]));
  const esperado = { 1: 'F1', 5: 'F1', 5.5: 'F2', 10: 'F2', 10.5: 'F3', 20: 'F3', 50: 'F3', 51: 'F4', 100: 'F4' };
  for (const [q, cod] of Object.entries(esperado)) assert.strictEqual(faixaPara(p, p.get('F1'), Number(q))?.codigo, cod, `${q}g`);
  assert.strictEqual(faixaPara(p, p.get('F1'), 101), null);
  assert.strictEqual(lerFaixa('maior que 5').deExclusivo, true);
  assert.strictEqual(lerFaixa('maior ou igual a 5').deExclusivo, false);
  assert.strictEqual(lerFaixa('> = 5').deExclusivo, false);
  // pedido de 10g montado pelo Tratamento de Texto usa a faixa de 10 (F2), e a conferência aceita
  const [r] = T.interpretarTudo('Vulgo: Ana\n10g Produto Y', p);
  const [ped] = T.montarPedidos(r, p);
  assert.match(ped.texto, /10g - Produto Y - COD:F2 - R\$ 270,00/);
  assert.ok(conferir(parsePedido(ped.texto), p, {}).ok);
});

test('vários itens na mesma linha (26/11/2026): "4 Cominho 2 tomate"', () => {
  const mk = (c, n, p) => [c, { codigo: c, nome: n, preco: p * 100, apartirDe: null, deExclusivo: false, ate: null, apelidos: [] }];
  const p = new Map([mk('C1', 'Cominho', 5), mk('T1', 'Tomate', 7.5), mk('X1', 'Produto X', 75)]);
  const itens = (txt) => T.interpretarTudo(txt, p)[0].itens.map((i) => `${i.quantidade}${i.unidade} ${i.grupo?.nome}`);
  assert.deepStrictEqual(itens('Vulgo - Einstesn\n4 Cominho 2 tomate\nTotal 35'), ['4x Cominho', '2x Tomate']);
  assert.deepStrictEqual(itens('Vulgo: Ana\n4kg cominho 2kg tomate'), ['4kg Cominho', '2kg Tomate']);
  assert.deepStrictEqual(itens('Vulgo: Ana\n2ml Cominho 4ml Tomate'), ['2ml Cominho', '4ml Tomate']);
  // não corta quando depois do número não vem um produto
  assert.deepStrictEqual(itens('Vulgo: Ana\nProduto X 10g - 75$'), ['10g Produto X']);
  const [r] = T.interpretarTudo('Vulgo - Einstesn\n4 Cominho 2 tomate\nTotal 35', p);
  assert.strictEqual(r.clienteGeral, 'Einstesn');
  assert.match(T.montarPedidos(r, p)[0].texto, /4x - Cominho - COD:C1 - R\$ 20,00\n2x - Tomate - COD:T1 - R\$ 15,00/);
});

test('palavra ambígua não vira apelido (30/11/2026): "mamao" com Mamão Papaya e Mamão Graúdo', () => {
  const mk = (c, n, p) => [c, { codigo: c, nome: n, preco: p * 100, apartirDe: null, deExclusivo: false, ate: null, apelidos: [] }];
  const p = new Map([mk('M1', 'Mamão Papaya', 10), mk('M2', 'Mamão Graúdo', 12), mk('T1', 'Tomate', 7.5)]);

  // 1º pedido: pergunta qual mamão; responder "1" resolve ESTE pedido, mas não aprende
  const [r] = T.interpretarTudo('Vulgo: Ana\n2 mamao', p);
  const pend = T.proximaPendencia(r);
  assert.strictEqual(pend.tipo, 'produto');
  assert.strictEqual(pend.opcoes.length, 2);
  const res = T.aplicarResposta(r, pend, '1', p, {});
  assert.ok(res.ok);
  assert.strictEqual(r.itens[0].grupo.nome, 'Mamão Papaya');
  assert.strictEqual(res.apelido, null);

  // 2º pedido: continua perguntando
  const [r2] = T.interpretarTudo('Vulgo: Bia\n3 mamao', p);
  assert.strictEqual(T.proximaPendencia(r2)?.opcoes.length, 2);

  // apelido ambíguo já gravado por versões antigas é ignorado
  const [r3] = T.interpretarTudo('Vulgo: Bia\n3 mamao', p, { aprendidos: { mamao: 'Mamão Papaya' } });
  assert.strictEqual(T.proximaPendencia(r3)?.tipo, 'produto');

  // palavra desconhecida continua sendo aprendida
  const [r4] = T.interpretarTudo('Vulgo: Bia\n3 papaia gigante', p);
  const res4 = T.aplicarResposta(r4, T.proximaPendencia(r4), 'Mamão Papaya', p, {});
  assert.ok(res4.ok);
  assert.deepStrictEqual(res4.apelido, { termo: 'papaia gigante', nome: 'Mamão Papaya' });
  // e nomes completos seguem diretos
  assert.strictEqual(T.interpretarTudo('Vulgo: Bia\n3 mamao graudo', p)[0].itens[0].grupo?.nome, 'Mamão Graúdo');
});

test('palavra por palavra (02/12/2026): "tomatinho viana" -> Tomate Viana', () => {
  const mk = (c, n, p) => [c, { codigo: c, nome: n, preco: p * 100, apartirDe: null, deExclusivo: false, ate: null, apelidos: [] }];
  const p = new Map([mk('T1', 'Tomate', 7.5), mk('TV', 'Tomate Viana', 9), mk('C1', 'Cebola', 5), mk('CB', 'Cebolinha', 3)]);
  const idx = T.indexar(p);
  const achar = (t) => T.acharProduto(t, idx, p).map((g) => g.nome);
  assert.deepStrictEqual(achar('tomatinho viana'), ['Tomate Viana']);
  assert.deepStrictEqual(achar('tomatinho'), ['Tomate']);
  assert.deepStrictEqual(achar('cebolinha'), ['Cebolinha']); // nome exato continua valendo primeiro
  assert.deepStrictEqual(achar('xyzabc'), []);
  const [r] = T.interpretarTudo('Vulgo: Ana\n2 tomatinho viana', p);
  assert.strictEqual(T.proximaPendencia(r), null);
  assert.match(T.montarPedidos(r, p)[0].texto, /2x - Tomate Viana - COD:TV/);
});
