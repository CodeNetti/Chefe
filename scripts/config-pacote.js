// Gera o config.json do pacote do cliente a partir do seu config.json.
// Uso (feito pelo empacotar.ps1): node scripts/config-pacote.js <origem> <destino>
const fs = require('fs');
const { removerPix } = require('../src/mensagens');
const [origem, destino] = process.argv.slice(2);
const config = JSON.parse(fs.readFileSync(origem, 'utf8'));
delete config.chavePix; // desde a 3.0.2 a chave Pix não é usada
config.mensagemCliente = removerPix(config.mensagemCliente);
config.enviarAoCliente = false; // versão Gabriel: a conferência fica só no grupo de pedidos
config.debug = false;
config.chromePath = '';
fs.writeFileSync(destino, JSON.stringify(config, null, 2) + '\n');
