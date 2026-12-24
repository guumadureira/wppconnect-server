# Originais recebidos no agente ChatGPT — 24/12/2026

## Falha constatada e correção

O MCP OAuth existente permite listar anexos e resolver originais através de `resources/read` autenticado. O agente operacional, porém, dispõe das chamadas de ferramentas, não da chamada avulsa de leitura de recursos. Seletores `central://` nunca são links públicos e não substituem o arquivo.

A alteração é aditiva e exclusiva do endpoint OAuth de leitura do ChatGPT:

- `baixar_arquivo_recebido({uri})` devolve um recurso MCP embutido (`content.type=resource`, `resource.blob`) com os bytes originais e um objeto de metadados: conversaId, mensagemId, arquivoId, nome, MIME, tamanho, SHA-256, URI e origem.
- `visualizar_imagem_recebida({uri})` devolve conteúdo nativo MCP do tipo imagem para JPEG/PNG recebidos e os mesmos metadados, útil para inspecionar fotografias. O original deve ser arquivado com o primeiro método; a visualização pode ser redimensionada pelo host.

Nenhum binário entra no texto JSON do modelo. Preserva `resources/read`, os seletores, a paginação e as demais ações existentes. Recupera um arquivo pronto de cada vez (até 20.000.000 bytes), sem chamadas à Meta, URLs públicas, recompressão ou alteração das conversas. Não aceita arquivo enviado, identificador alheio, URI não listada ou credencial do canal legado no OAuth. Revalida o vínculo conversa/mensagem recebida/anexo e o mesmo escopo OAuth a cada chamada. A auditoria existente registra ferramenta, conversa e resultado, não conteúdo. Não amplia o escopo `central:read`, não habilita envio e não altera compartilhamento do workspace.

## Como validar sem clientes reais

`npm test` usa dados fictícios. Testes novos cobrem o tamanho e hash exatos, o formato MCP sem base64 no texto, a visualização nativa, recusa ao canal legado, autenticação, escopo de uma conversa, vínculo adulterado e anexo não recebido, pendente ou inconsistente/acima do limite. O teste de escopo completo continua sem chamadas externas ou rascunhos de envio.

## Ativação — depois de publicar o servidor aprovado

1. Conferir a revisão de produção em `/healthz` conforme o procedimento de backup e deploy existente.
2. Na administração do workspace ChatGPT, localizar o app da Central já publicado; atualizar as ações/Refresh. Não recriar o app nem alterar as credenciais. Revisar somente as novas ações.
3. No editor Domum | Operacional, habilitar/testar as novas ações da Central. Atualizar o agente já publicado.
4. Fazer um teste autorizado com arquivo de exemplo conhecido: abrir foto via `visualizar_imagem_recebida`, recuperar o original via `baixar_arquivo_recebido`; **verificar se o host agente fornece um arquivo nativo que a ferramenta de upload SharePoint consegue usar**.
5. Confirmar o nome, o caminho, o tamanho e SHA-256 da cópia no SharePoint. Nunca declarar que um arquivo foi arquivado meramente porque a listagem ou leitura retornou metadados.

A especificação MCP admite recursos binários embutidos e imagens em respostas de ferramentas, mas a materialização em arquivo nativo e o transporte de um arquivo entre ferramentas são funcionalidades do host. A documentação do agente não garante esse handoff. O teste acima é um critério de aceite obrigatório. Se a ferramenta produzir apenas a apresentação e não um arquivo transferível, manter a recuperação autenticada pela interface e implementar transferência servidor-a-servidor separada. O serviço atual não dispõe de credencial Graph: qualquer escrita direta exigirá aplicativo Microsoft com permissões mínimas no site/pastas autorizados, confirmação do alvo e prevenção de sobrescrita/duplicatas. Não colocar token de diretoria no agente nem criar URL pública para anexos.

A alteração cobre os anexos atualmente listados pelo MCP da conversa individual. Não altera o esquema/ingestão independente de grupos nem afirma disponibilidade de arquivos não armazenados.

Referências: [OpenAI: conectar MCP personalizado](https://help.openai.com/pt-br/articles/12584461-connecting-custom-mcp-servers-in-chatgpt); [Agentes do workspace](https://help.openai.com/pt-br/articles/20001143-chatgpt-workspace-agents-for-enterprise-and-business); [MCP tools](https://modelcontextprotocol.io/specification/2025-06-18/server/tools).
