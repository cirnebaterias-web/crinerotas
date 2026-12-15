# Disponibilidade e autorrecuperação do Supabase

## Objetivo e limite da automação

O workflow `Supabase availability` executa uma função PostgreSQL mínima e somente leitura a cada seis horas. Isso produz atividade real no banco sem consultar registros de negócio. Se três tentativas falharem, o monitor consulta a Management API e solicita restauração somente quando o estado é exatamente `INACTIVE`.

Esta é uma mitigação para o plano Free. Ela não substitui a garantia de não pausa do plano Pro e não constitui um SLA.

## Configuração no GitHub

Configure no repositório:

| Tipo | Nome | Conteúdo |
| --- | --- | --- |
| Variable | `SUPABASE_PROD_URL` | Origem HTTPS do projeto, sem caminho ou query string |
| Variable | `SUPABASE_PROD_PROJECT_REF` | Referência exata do projeto de produção |
| Secret | `SUPABASE_PROD_PUBLISHABLE_KEY` | Chave publicável usada apenas no RPC dedicado |
| Secret | `SUPABASE_PROD_MANAGEMENT_TOKEN` | Token dedicado e restrito à restauração do projeto |

Crie o token de gerenciamento especificamente para esta automação. Restrinja-o ao projeto de produção e somente às permissões `projects_read` (leitura do estado) e `project_admin_write` (restauração), ou aos equivalentes atuais documentados pelo Supabase. Não use `service_role`, token do aplicativo, token pessoal amplo ou credencial do Supabase CLI.

O monitor valida que a URL corresponde à referência informada. A chave publicável só é enviada ao host `<project-ref>.supabase.co`; o token de gerenciamento só é enviado para `api.supabase.com`.

## Operação

Execução local, sem restauração:

```powershell
$env:SUPABASE_PROD_URL = 'https://<project-ref>.supabase.co'
$env:SUPABASE_PROD_PROJECT_REF = '<project-ref>'
$env:SUPABASE_PROD_PUBLISHABLE_KEY = '<publishable-key>'
$env:SUPABASE_PROD_MANAGEMENT_TOKEN = '<scoped-management-token>'
npm run ops:supabase:availability -- --json
```

Inclua `--restore` somente em contexto operacional autorizado. No GitHub, use **Actions → Supabase availability → Run workflow**. A execução saudável deve encerrar com código `0`, resultado `healthy` e sem chamar a Management API.

O cron é `17 */6 * * *` em UTC. Workflows agendados rodam a partir do branch padrão e podem sofrer atraso do próprio GitHub Actions; a execução no minuto 17 evita a maior concentração do início da hora.

## Resultados e códigos de saída

| Código | Significado |
| ---: | --- |
| `0` | Banco saudável ou recuperação concluída e verificada |
| `2` | Argumentos ou configuração inválidos |
| `3` | Projeto inativo sem `--restore`, ou projeto saudável com banco inacessível |
| `4` | Management API indisponível ou estado desconhecido |
| `5` | Restauração recusada, timeout ou verificação final falhou |

O resumo do job contém somente fase, classificação, estado, tentativas e indicação de restauração. Nunca copie secrets, headers ou respostas completas para issues, comentários ou logs.

## Máquina de estados segura

- `ACTIVE_HEALTHY` com probe falhando: alerta; não restaura.
- `INACTIVE`: restaura uma vez, somente com `--restore`.
- `COMING_UP` ou `RESTORING`: acompanha; não envia nova restauração.
- Qualquer outro estado: alerta; não restaura.
- Após `ACTIVE_HEALTHY`: repete o probe real e só conclui se o banco responder.

## Verificação do alerta

1. Execute manualmente com secrets válidos e confirme o job verde e o resumo `healthy`.
2. Em uma branch de teste, informe temporariamente uma referência incompatível e execute o script localmente, sem alterar secrets de produção. Confirme código `2` e saída sem valores sensíveis.
3. No GitHub, a falha do job e a anotação `Supabase indisponivel` são o alerta desta story. Verifique se as notificações de Actions do repositório chegam aos responsáveis operacionais.

## Rotação e revogação

1. Crie um novo token dedicado com o mesmo escopo mínimo.
2. Antes de alterar o GitHub, use o token novo em uma consulta somente leitura à Management API (`GET /v1/projects`). Confirme que a resposta contém o `SUPABASE_PROD_PROJECT_REF` esperado e não expõe projetos fora do escopo pretendido; não imprima nem persista o token.
3. No Dashboard do Supabase, confirme no token novo o recurso restrito ao projeto de produção, `Projects (account-wide)` somente leitura e `Project settings` com leitura e escrita — permissão necessária para restaurar. As demais permissões devem permanecer sem acesso.
4. Atualize `SUPABASE_PROD_MANAGEMENT_TOKEN` no GitHub sem imprimir seu valor. O caminho saudável do workflow não usa a Management API e, isoladamente, não valida esse token.
5. Execute o workflow manual e confirme o caminho saudável.
6. Somente após as verificações separadas do token e do workflow, revogue o token anterior no Supabase.
7. Para a chave publicável, atualize o secret e repita o smoke antes de revogar a chave anterior.

## Desativação e rollback

Para interromper somente a agenda e preservar execuções manuais, remova temporariamente apenas o gatilho `schedule` do workflow no branch padrão, mantendo `workflow_dispatch`, por meio de PR revisado. Para uma pausa emergencial pela interface do GitHub Actions, desabilite o workflow inteiro; nesse caso, ele precisa ser reabilitado antes de qualquer execução manual. Para retomar a agenda, restaure o gatilho `schedule` e confirme um smoke manual.

Para remover a superfície de banco, aplique `supabase/rollbacks/20261124140000_supabase_availability_probe.rollback.sql` pelo processo controlado de migração. O rollback remove a função e revoga o `USAGE` de `anon` no schema `api`. Depois, remova ou reverta o workflow e apague os secrets/variables que não tiverem outro consumidor.

Nunca pause, restaure ou exclua o projeto como teste de rotina. O caminho de autorrecuperação é coberto por testes unitários com respostas simuladas; produção recebe apenas o smoke saudável.
