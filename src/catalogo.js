// Carrega a planilha de produtos (COD - Nome - Preço).
// A planilha é relida automaticamente quando o arquivo é alterado,
// então dá para atualizar preços sem reiniciar o sistema.
//
// Colunas opcionais:
// - "A partir de": faixas de preço. Cada faixa é uma linha com o MESMO Nome e COD próprio.
//     1010 | Produto X | A partir de 0  | 80
//     1020 | Produto X | A partir de 50 | 70
//   Para uma quantidade, vale a faixa de maior "A partir de" que seja <= quantidade.
// - "Apelidos": outros nomes do produto, separados por vírgula (usados no grupo Tratamento de Texto).

const fs = require('fs');
const ExcelJS = require('exceljs');
const { normalizar, normalizarCodigo, paraCentavos, log } = require('./util');

const CABECALHOS = {
  codigo: ['cod', 'codigo', 'cod.', 'código'],
  nome: ['nome', 'produto', 'descricao', 'descrição'],
  preco: ['preco', 'preço', 'valor', 'preco unitario', 'preço unitário', 'valor unitario'],
  apartirDe: ['a partir de', 'apartir de', 'qtd minima', 'quantidade minima', 'minimo', 'faixa'],
  apelidos: ['apelidos', 'apelido', 'sinonimos', 'outros nomes'],
};

/** Extrai o valor "puro" de uma célula do ExcelJS (fórmula, rich text, hyperlink...). */
function valorCelula(cell) {
  const v = cell.value;
  if (v === null || v === undefined) return null;
  if (typeof v === 'object') {
    if ('result' in v) return v.result; // fórmula
    if ('richText' in v) return v.richText.map((r) => r.text).join('');
    if ('text' in v) return v.text; // hyperlink
    if (v instanceof Date) return v.toISOString();
  }
  return v;
}

function identificarColunas(row) {
  const colunas = {};
  row.eachCell((cell, col) => {
    const h = normalizar(valorCelula(cell));
    for (const [campo, nomes] of Object.entries(CABECALHOS)) {
      if (!colunas[campo] && nomes.map(normalizar).includes(h)) colunas[campo] = col;
    }
  });
  return colunas.codigo && colunas.nome && colunas.preco ? colunas : null;
}

/**
 * Lê a célula "A partir de" como faixa { apartirDe, deExclusivo, ate } (ate = { valor, inclusivo } | null).
 *   50 | "50" | "50g" | "50+" | "a partir de 50" -> a partir de 50 (inclui o 50), sem limite
 *   "<50 g" | "até 49" | "menos de 50"            -> de 0 até 50 (exclusivo) / 49 (inclusivo)
 *   "≥50 e <100 g" | "50 a 99" | "de 50 até 99"   -> de 50 até 100 (exclusivo) / 99 (inclusivo)
 *   "<=5g" | ">5g <=10g" | ">10 <= 50g"            -> "<=" inclui o número; ">" NÃO inclui (5g fica na 1ª)
 *   "" -> sem faixa. Texto sem número -> null (aviso na leitura).
 */
function lerFaixa(v) {
  const vazia = { apartirDe: null, deExclusivo: false, ate: null };
  if (v === null || v === undefined || String(v).trim() === '') return vazia;
  if (typeof v === 'number') return { ...vazia, apartirDe: v };
  const s = normalizar(v).replace(/(\d),(\d)/g, '$1.$2');
  const faixa = { ...vazia };
  let anterior = 0;
  let achou = false;
  for (const m of s.matchAll(/\d+(?:\.\d+)?/g)) {
    const n = Number(m[0]);
    const op = s.slice(anterior, m.index);
    const sinal = op.replace(/\s+/g, ''); // "< =" -> "<="
    anterior = m.index + m[0].length;
    achou = true;
    if (/[<≤]|\bate\b|menos|menor|abaixo|max/.test(op)) {
      // limite de cima: "<=", "≤", "até", "menor ou igual" incluem o número
      faixa.ate = { valor: n, inclusivo: /≤|<=|=</.test(sinal) || /\bate\b|max|igual/.test(op) };
    } else if (/[>≥]|acima|mais|maior|partir|min/.test(op) || faixa.apartirDe === null) {
      // limite de baixo: ">" e "acima de/mais de/maior que" NÃO incluem; ">=", "≥", "a partir de" incluem
      faixa.apartirDe = n;
      faixa.deExclusivo = (/>/.test(sinal) && !/>=|=>/.test(sinal)) || (/acima|mais|maior/.test(op) && !/igual/.test(op));
    } else if (!faixa.ate) {
      faixa.ate = { valor: n, inclusivo: true }; // 2º número sem sinal: "50 a 99", "50-99"
    }
  }
  if (!achou) return null;
  if (faixa.apartirDe === null && faixa.ate) faixa.apartirDe = 0;
  return faixa;
}

async function lerPlanilha(caminho) {
  const wb = new ExcelJS.Workbook();
  await wb.xlsx.readFile(caminho);
  const ws = wb.worksheets[0];
  if (!ws) throw new Error('A planilha não tem nenhuma aba');

  // Procura a linha de cabeçalho nas 10 primeiras linhas
  let colunas = null;
  let linhaCabecalho = 0;
  for (let r = 1; r <= Math.min(10, ws.rowCount); r++) {
    colunas = identificarColunas(ws.getRow(r));
    if (colunas) {
      linhaCabecalho = r;
      break;
    }
  }
  if (!colunas) {
    throw new Error('Cabeçalho não encontrado. A planilha precisa das colunas COD, Nome e Preço');
  }

  const produtos = new Map();
  const avisos = [];
  for (let r = linhaCabecalho + 1; r <= ws.rowCount; r++) {
    const row = ws.getRow(r);
    const codigoBruto = valorCelula(row.getCell(colunas.codigo));
    if (codigoBruto === null || String(codigoBruto).trim() === '') continue;

    const codigo = normalizarCodigo(codigoBruto);
    const nome = String(valorCelula(row.getCell(colunas.nome)) ?? '').trim();
    const preco = paraCentavos(valorCelula(row.getCell(colunas.preco)));

    if (preco === null) {
      avisos.push(`Linha ${r}: preço inválido para COD ${codigo}`);
      continue;
    }
    if (produtos.has(codigo)) avisos.push(`Linha ${r}: COD ${codigo} duplicado (vale a última linha)`);
    let faixa = colunas.apartirDe ? lerFaixa(valorCelula(row.getCell(colunas.apartirDe))) : lerFaixa(null);
    if (!faixa) {
      avisos.push(`Linha ${r}: "A partir de" sem número para COD ${codigo} (faixa ignorada)`);
      faixa = lerFaixa(null);
    }
    const apelidos = colunas.apelidos
      ? String(valorCelula(row.getCell(colunas.apelidos)) ?? '')
          .split(/[,;\n]/)
          .map((a) => a.trim())
          .filter(Boolean)
      : [];
    produtos.set(codigo, { codigo, nome: nome || `COD ${codigo}`, preco, apartirDe: faixa.apartirDe, deExclusivo: faixa.deExclusivo, ate: faixa.ate, apelidos });
  }
  return { produtos, avisos };
}

/** Todas as linhas (faixas) com o mesmo nome do produto. */
function faixasDe(produtos, nome) {
  const alvo = normalizar(nome);
  return [...produtos.values()].filter((p) => normalizar(p.nome) === alvo);
}

/**
 * Faixa certa de um produto para a quantidade.
 * Sem coluna "A partir de" preenchida para esse nome -> o próprio produto.
 * Quantidade fora de todas as faixas -> null.
 */
function faixaPara(produtos, produto, quantidade) {
  const irmaos = faixasDe(produtos, produto.nome);
  if (!irmaos.some((p) => (p.apartirDe ?? null) !== null || p.ate)) return produto;
  const cabe = (p) => {
    const de = p.apartirDe ?? 0;
    const acimaDoMinimo = p.deExclusivo ? quantidade > de : quantidade >= de; // ">5" não inclui o 5
    const abaixoDoMaximo = !p.ate || (p.ate.inclusivo ? quantidade <= p.ate.valor : quantidade < p.ate.valor);
    return acimaDoMinimo && abaixoDoMaximo;
  };
  const validas = irmaos.filter(cabe).sort((a, b) => (b.apartirDe ?? 0) - (a.apartirDe ?? 0));
  return validas[0] ?? null;
}

class Catalogo {
  constructor(caminho) {
    this.caminho = caminho;
    this.produtos = null;
    this.mtime = 0;
  }

  /** Retorna o Map de produtos, recarregando se o arquivo mudou. */
  async obter() {
    const stat = fs.statSync(this.caminho); // lança erro se o arquivo não existir
    if (!this.produtos || stat.mtimeMs !== this.mtime) {
      const { produtos, avisos } = await lerPlanilha(this.caminho);
      avisos.forEach((a) => log('⚠️  Planilha:', a));
      this.produtos = produtos;
      this.mtime = stat.mtimeMs;
      log(`📦 Planilha carregada: ${produtos.size} produtos`);
    }
    return this.produtos;
  }
}

module.exports = { Catalogo, lerPlanilha, lerFaixa, faixasDe, faixaPara };
