/**
 * Forge backend entrypoint barrel (`manifest.yml` -> `index.<export>`).
 *
 * Re-exports every Forge runtime handler declared under `modules.function` in
 * `./manifest.yml`, spanning Rovo/MCP actions, lifecycle/issue triggers, async
 * `@forge/events` queue consumers, Teamwork Graph connector hooks, and UI Kit resolvers.
 * Verified by `./tests/unit/manifest.test.ts` to keep manifest bindings aligned.
 */

// 21 CFR Part 11 hash-chain verification Rovo/MCP action (`verifyPart11ChainFn`).
export { verifyPart11ChainAction as verifyPart11Chain } from './rovo/verifyPart11ChainAction';

// App lifecycle triggers (`appLifecycleTriggerFn`), DDL queue consumer (`migrationConsumerFn`),
// and hourly CAPA SLA monitor (`slaCheckFn`).
export { appLifecycleTrigger, migrationConsumer, slaCheck } from './handlers/lifecycle';

// Teamwork Graph connector lifecycle and ingestion runner (`clinguard-edc-connector`).
export { onConnectionChange, taskRunner, validateConnection } from './handlers/connector';

// Async CAPA threshold & EHR build validation escalation consumer (`escalationConsumerFn`).
export { escalationConsumer } from './handlers/escalationConsumer';

// Real-time Jira issue/comment trigger for Safe-Harbor Quarantine and manual PD escalation (`jiraIssueTriggerFn`).
export { jiraIssueTrigger } from './handlers/jiraIssueTrigger';

// Single-writer serialized consumer for 21 CFR Part 11 Electronic Signature appends (`part11LedgerConsumerFn`).
export { part11LedgerConsumer } from './handlers/part11LedgerConsumer';

// Five isolated UI Kit `render: native` resolvers corresponding to the five frontend surfaces.
export { adminPageResolver } from './resolvers/adminPageResolver';
export { issuePanelResolver } from './resolvers/issuePanelResolver';
export { portalPanelResolver } from './resolvers/portalPanelResolver';
export { realtimeBgResolver } from './resolvers/realtimeBgResolver';
export { sopBylineResolver } from './resolvers/sopBylineResolver';

// Rovo agent & MCP action handlers (ticket #24)
export { classifyDeviationAction as classifyDeviation } from './rovo/classifyDeviationAction';

export { checkSiteThresholdAction as checkSiteThreshold } from './rovo/checkSiteThresholdAction';

export { generateNtfDraftAction as generateNtfDraft } from './rovo/generateNtfDraftAction';
