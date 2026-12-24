# SICAM: manual de uma página

Para o policial que vai usar o sistema. Abra o endereço informado pela equipe de TI (algo como http://IP-da-máquina:5173) e entre com sua matrícula e senha.

## O que o SICAM faz

Compara imagens de satélite de anos diferentes sobre a área que você desenha e mostra onde havia mata e hoje não há. No fim, gera uma Carta-Imagem em PDF e um pacote de arquivos para anexar ao processo. Tudo é feito neste computador, sem enviar dados para fora.

## Passo a passo

1. **Novo caso.** No menu "Casos & Cartas-Imagem", clique em novo caso. Desenhe o limite do lote no mapa ou importe um arquivo KML ou shapefile. Preencha título e, se tiver, o responsável (nome, CPF ou CNPJ e município). Pode ficar em branco.
2. **Dano e referência (opcional).** Você não precisa marcar o dano para emitir a carta: descobrir a área desmatada é o trabalho do sistema. Sem dano marcado, a carta destaca o "Desmatamento detectado (indicativo)", com o período das imagens. Se quiser delimitar um recorte seu (por exemplo o trecho de um auto), marque o polígono em "Dano e referência" na página do caso e, se precisar, ajuste os vértices. O sistema guarda os vértices originais. Um ponto de referência também pode ser marcado.
3. **Linha do tempo.** Na página do caso, clique em "Nova linha do tempo". O sistema escolhe sozinho as imagens de cada ano. Aguarde a barra de progresso. Imagens de 1998 e 2008 (Landsat) aparecem como referência histórica, quando escolhidas. Se o sistema ficar em dúvida sobre nuvem no lote, ele mostra a foto para você aprovar ou recusar antes de gerar o pacote.
4. **Conferir.** Abra a série e veja cada ano. Confira os polígonos marcados em cada comparação. Mantenha, descarte ou ajuste o que o sistema marcou. A decisão final é sempre sua. O desmatamento detectado aparece no mapa principal da carta como um contorno cinza tracejado.
5. **Emitir.** Confirme as marcações ("Confirmar todas" ou uma a uma). Se preferir emitir sem revisar, a carta sai com o aviso "Detecção automática não revisada". Quando estiver satisfeito, clique em "Emitir Carta-Imagem & Congelar Versão". A versão fica travada: não dá mais para mudar polígonos dela. Baixe o PDF e o pacote .zip.
6. **Verificar um arquivo.** O menu "Verificar Integridade" confere se um PDF ou .zip é igual ao emitido pelo sistema, comparando a assinatura SHA-256.

## Leia antes de assinar a carta

- As imagens e áreas calculadas são material de apoio. Quem decide e assina é o policial.
- Nuvens, sombras e falta de imagem podem esconder parte da área. O quadro de resumo mostra a porcentagem de nuvem de cada ano.
- Se uma carta emitida tiver erro, não edite: crie uma nova versão. A anterior continua guardada para auditoria.
- Preencha dados pessoais (nome, CPF ou CNPJ) só se forem necessários para a carta.

## Perfis

- **Analista:** cria casos, séries e emite cartas.
- **Auditor:** consulta casos e a trilha de auditoria, sem alterar nada.
- **Administrador:** cadastra operadores, define o nome e o logo nos cabeçalhos dos PDFs.

## Problemas comuns

- Tela de login não abre: veja se o computador está na rede do Batalhão e chame a TI.
- A série ficou parada: espere alguns minutos (busca de imagens na internet pode demorar). Se passar de 30 minutos, peça à TI para olhar o registro do worker.
- Esqueci a senha: peça ao administrador para criar uma nova.
