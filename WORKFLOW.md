# Regras de segurança do fleet-live

## O que aconteceu
Uma edição parcial deixou `project` referenciado em `render()` depois que o parâmetro
foi removido da assinatura. O hook `ctx.session.hook("context")` roda em **toda**
requisição de **todo** projeto, então o `ReferenceError` derrubou todos os prompts.

## Regras
1. **Nunca editar** `~/.config/opencode/plugins/fleet-live` diretamente.
   Todo trabalho acontece aqui (`~/Documents/LLM-Test/fleet-live-dev`), que não é carregado.
2. Toda alteração que toca o hook de contexto ou tools passa por:
   - `npm run check` (typecheck de `index.ts`, `rpc.ts`, `gui.tsx`);
   - `npm run build` (bundle do GUI);
   - leitura da diff antes de promover.
3. O hook de contexto é **fail-open**: qualquer erro é engolido e o prompt segue
   sem o bloco do fleet-live. Nenhum bug do plugin deve parar o opencode.
4. Promoção só com `./promote.sh`, mediante pedido explícito. Ele valida, faz
   backup do caminho vivo e copia de uma vez. **Reiniciar o opencode depois.**
5. Se algo falhar após promover: restaurar o `.bak.<timestamp>` e reiniciar.
6. `tui.tsx` tem erros de typecheck pré-existentes (JSX customizado não tipado).
   Por isso `npm run check` usa `tsconfig.check.json`, que cobre só os arquivos editados.
