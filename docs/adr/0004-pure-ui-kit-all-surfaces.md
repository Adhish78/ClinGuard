# 0004. Standardize All Five UI Surfaces on Pure UI Kit (`@forge/react` v10+)

ClinGuard standardizes all five Forge UI modules (`jira:issuePanel`, `jira:adminPage`, `jira:issueViewBackgroundScript`, `jiraServiceManagement:portalRequestDetailPanel`, and `confluence:contentBylineItem`) on **100% UI Kit (`@forge/react` v10+, `render: native`)** using the **Variant A (Tabs + ProgressTracker + Modal)** UX pattern, rather than mixing Custom UI iframe bundles for Jira panels and admin pages. Verified Forge documentation confirms UI Kit provides `Tabs`, `Modal`, `Textfield` (`type="password"` for Sign-Off PIN masking), `ProgressTracker`, `DynamicTable`, `SectionMessage`, and full `@forge/bridge` access (`invoke`, `showFlag`, `realtime.subscribeGlobal`, `requestTeamworkGraph`, and `rovo.open`), while avoiding Custom UI build pipelines, resource quotas, and Confluence iframe `<a href>` link-click restrictions.

## Considered Options

- **Custom UI + UI Kit Hybrid:** Rejected for MVP because maintaining Vite/Webpack iframe bundles alongside UI Kit increases build/deploy complexity and exposes `confluence:contentBylineItem` to sandboxed iframe link restrictions, without providing any compliance capability that UI Kit lacks.
- **Custom UI `jira:adminPage` with manifest `pages`/`sections` subpages:** Rejected because UI Kit `Tabs` inside a single `render: native` `jira:adminPage` covers all five admin sections cleanly without requiring a Custom UI bundle.

## Consequences

- `manifest.yml` declares `render: native` on all five UI modules and omits `pages` / `sections` subpages on `jira:adminPage`, using in-page `@forge/react` `Tabs` instead.
- `jira:issuePanel` uses pure UI Kit vertical workflow step cards + `ProgressBar` (replacing `ProgressTracker` for clearer step status, signer/role metadata, and reliable rendering in narrow issue panels), `Modal` + `Textfield type="password"` for 21 CFR §11.200 Sign-Off PIN challenges, `SectionMessage`, and `DynamicTable`.
- `jira:issueViewBackgroundScript` runs as a `render: native` invisible container with a declared `resolver` for `@forge/realtime` `signRealtimeToken()` and `@forge/bridge` `showFlag()`.
- If an isolated custom visualization is ever required post-MVP, UI Kit's `<Frame>` escape hatch can embed a single static resource without converting the rest of the app to Custom UI.
