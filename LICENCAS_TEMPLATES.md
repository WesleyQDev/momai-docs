# Licenças e Créditos de Templates, Fontes, Ícones e Bibliotecas — MomAI Docs

Todos os ativos próprios distribuídos com a extensão **MomAI Docs** são licenciados sob a **MIT** (ver [`LICENSE`](LICENSE)) e possuem licença compatível com uso pessoal, acadêmico e comercial. As dependências de terceiros seguem as licenças indicadas na seção 4 — incluindo um componente **MPL-2.0** com obrigações próprias, destacado abaixo.

## 1. Fontes Tipográficas Referenciadas (SIL Open Font License 1.1)

Nenhum arquivo de fonte é distribuído com a extensão. Os nomes abaixo são apenas **referenciados** nos design-tokens dos templates e nas pré-visualizações; a renderização recorre às fontes padrão do sistema/host (fontes padrão do pdf-lib nos PDFs e fontes instaladas no sistema/Chromium nos demais formatos), com substituição pelo ambiente quando a fonte nomeada não está disponível. Até que arquivos de fonte passem a ser empacotados, nenhuma fonte OFL é embarcada no artefato distribuído.

| Família | Referenciada em | Autor | Licença | Comercial | Atribuição | URL |
|---|---|---|---|---|---|---|
| **Inter** | UI, relatórios modernos, apresentações e vídeos | Rasmus Andersson | SIL OFL 1.1 | Sim | Não exigida | https://github.com/rsms/inter |
| **Liberation Serif** | Normas ABNT (métrica Times New Roman), ofícios e pareceres | Red Hat / Liberation Fonts | SIL OFL 1.1 | Sim | Não exigida | https://github.com/liberationfonts/liberation-fonts |
| **Liberation Sans** | Normas ABNT (métrica Arial) e relatórios técnicos | Red Hat / Liberation Fonts | SIL OFL 1.1 | Sim | Não exigida | https://github.com/liberationfonts/liberation-fonts |
| **Merriweather** | Apostilas editoriais e citações de destaque | Sorkin Type | SIL OFL 1.1 | Sim | Não exigida | https://github.com/SorkinType/Merriweather |
| **JetBrains Mono** | Código, fórmulas e tabelas técnicas | JetBrains | SIL OFL 1.1 | Sim | Não exigida | https://github.com/JetBrains/JetBrainsMono |

## 2. Ícones e Elementos Visuais

| Pacote / Ativo | Uso | Autor | Licença | Comercial | URL |
|---|---|---|---|---|---|
| **Ícones SVG internos** | Ícones da interface, slides, mapas mentais e cenas SVG — componentes SVG inline desenhados à mão no código da extensão; nenhuma biblioteca de ícones de terceiros é importada na interface distribuída | WesleyQDev / MomAI Docs | MIT | Sim | [`LICENSE`](LICENSE) |
| **Componentes SVG MomAI Docs** | Diagramas e cenas SVG dos vídeos, slides e mapas mentais | WesleyQDev / MomAI | MIT | Sim | https://opensource.org/licenses/MIT |
| **Vinhetas Sintéticas de Áudio** | Abertura/encerramento opcional de podcasts | MomAI Docs (síntese PCM local) | CC0 1.0 | Sim | https://creativecommons.org/publicdomain/zero/1.0/ |

## 3. Templates por Ferramenta

Os templates embutidos são de autoria MomAI Docs, licenciados sob **MIT** (uso comercial permitido). A contagem abaixo descreve o modelo do registro em tempo de execução (`BUILTIN_TEMPLATES` em `src/core/templates/template-registry.ts`), conferida contra o teste `test/templates-golden.test.ts`:

- **52 templates-base** escritos à mão: Ofícios (5), Apostilas (5), ABNT (5), Folha Timbrada (5), PowerPoint (6), Podcasts (5), Vídeos (5), Relatórios (5), Flashcards (2), Mapas Mentais (2), XLSX (1), Currículo (1), Plano de Aula (1), Ata (1), Contrato (1), FAQ (1) e Newsletter (1).
- **Expansão por temas visuais**: o registro completa 14 ferramentas primárias (Ofícios, Apostilas, ABNT, Folha Timbrada, PowerPoint, Podcast, Vídeo, Relatórios, Flashcards, Mapas Mentais, XLSX, Currículo, Plano de Aula e Ata) até **15 templates por ferramenta** com variantes dos temas visuais, totalizando **213 templates embutidos** nesta revisão (14 × 15 + 1 de Contrato, 1 de FAQ e 1 de Newsletter) — acima do mínimo de 210 assegurado pelo teste. A fonte de verdade é o registro/teste, não este texto: confira lá antes de citar contagens.
- Notas por ferramenta: **Ofícios** seguem o padrão oficial baseado no Manual de Redação da Presidência da República (domínio público); **ABNT** usa regras tipográficas e bibliográficas baseadas nas normas ABNT NBR 14724, NBR 10520, NBR 6023, NBR 6022 e NBR 10719 e inspiração estrutural na especificação aberta abnTeX2 (LPPL 1.3c, https://www.abntex.net.br/); **Folha Timbrada** preserva integralmente o arquivo original fornecido pelo usuário.

## 4. Bibliotecas de Renderização e Extração

| Biblioteca | Licença | Comercial |
|---|---|---|
| `docx` | MIT | Sim |
| `pdf-lib` | MIT | Sim |
| `pptxgenjs` | MIT | Sim |
| `fflate` | MIT | Sim |
| `unpdf` | MIT | Sim |
| `zod` | MIT | Sim |
| `@resvg/resvg-wasm` | MPL-2.0 | Sim, com obrigações MPL-2.0 |

### `@resvg/resvg-wasm` (MPL-2.0)

A versão empacotada (`^2.6.2`, cf. `package.json`) é licenciada sob a **Mozilla Public License 2.0** — copyleft em nível de arquivo, distinto das licenças MIT das demais bibliotecas. Repositório upstream: https://github.com/yisibl/resvg-js

Obrigações e decisão de empacotamento registradas:

- Manter os avisos de copyright e de licença MPL-2.0 que acompanham o componente e preservar este registro de atribuição no artefato distribuído.
- Disponibilizar o código-fonte correspondente aos arquivos cobertos (builds binários/WASM) junto ao pacote ou por meio de uma oferta de fonte válida, incluindo alterações locais em arquivos cobertos, quando houver.
- **Decisão:** tratar `@resvg/resvg-wasm` como componente MPL-2.0 destacado no pacote — o artefato distribuído acompanha este aviso e a referência ao código-fonte upstream acima, em vez de absorver o componente sob a licença MIT do restante do projeto.
