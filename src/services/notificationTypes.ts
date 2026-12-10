/**
 * src/services/notificationTypes.ts
 *
 * Central vocabulary for the notification rules engine: the discriminated
 * `trigger` union, the endpoint `scope` selector, severities, clear behaviors,
 * and the operator/metric/field catalogs. Shared by the rule routes
 * (validation), the engine (evaluation), the rule service (scope match), and
 * the schema endpoint that drives the builder UI — so the vocabulary lives in
 * exactly one place and the frontend never hardcodes it.
 *
 * CQ-B063: the vocabulary itself now lives in src/services/notificationTypes/*.ts
 * (scope conditions, triggers, actions, specificity, the rule schema, the action
 * walk, metric metadata, alert groups, the builder vocabulary); this file is the
 * one import path every consumer keeps, re-exporting each public name.
 */

// CQ-B063 — grouped alerts + delivery ownership (Polaris rule 75) (notificationTypes/alertGroups.ts).
export { type AlertMember, type SpanCounts, countNoun, wholeGroupSubject, groupKeyOf, ruleGroupsByAsset, ALERT_GROUP_FOLD_BY, type AlertGroupFoldBy, foldSpansDevices, effectiveMinFailingPercent, failingPercentMet, automationFoldTarget, WHOLE_GROUP_FOLD_TARGET, triggerCanJoinGroup, alertScopeOf, activeMembers, mergeMembers, markMemberLeft, type GroupChange, classifyGroupChanges, describeGroupChanges, type PendingGroupChanges, hasNewFault, queueGroupChanges, refreshMemberContext, memberMatches, groupSeverity, primaryMember, renderMemberList, type DeliveryOwner, alertOwnerOf, dimensionSpaceOf, dimensionNounOf, buildSchemaCatalog, scopeConditionMeta } from "./notificationTypes/alertGroups.js";

export { METRIC_META, FIELD_META, CHANGE_TYPE_META, triggerDimensionApplicable } from "./notificationTypes/metricMeta.js";

// CQ-B063 — the action walk, reset matching (Polaris rule 145), follow-up policy (notificationTypes/actionWalk.ts).
export { type RuleActionCarrier, type RuleActionRef, allRuleActionRefs, ruleHasAnyEscalation, escalationTierStateKey, REPEAT_STATE_KEY, repeatStateKey, effectiveAckNoteForSeverity, repeatingActionsForSeverity, allRepeatsOf, escalationChainsForSeverity, type EscalationFiredRecord, parseEscalationFired, appendEscalationFired, expandResetActions, refreshMatchedResetSnapshots, followUpPolicy, isAssetScopedTrigger } from "./notificationTypes/actionWalk.js";

export { type RuleInput, type PreviewRuleInput, actionsToTargets, legacyMirrorOfV2, ruleInputSchema, previewInputSchema, normalizeEscalationToV2, normalizeRuleToV2, parseSeverityBands } from "./notificationTypes/ruleSchema.js";

export { scopeRankLabel, scopeRank, type ScopeAsset, scopeIsUnconstrained, scopeMatchesAsset, triggerSignature, type ShadowIndex, buildShadowIndex, isAssetShadowed, DEVICE_FILTER_DIMENSIONS, type DeviceFilterAsset, deviceFilterMatch, isDownDetectionTrigger } from "./notificationTypes/specificity.js";

export { CHANNEL_TYPES, type ChannelType, CHANNEL_TRANSPORT, CHANNEL_TYPE_META, emailRecipientsSchema, emailCompositionSchema, escalationSchema, RESET_EVENT_SUGGESTIONS, notifyChannelIds, actionSchema, escalationV2Schema, repeatConfigSchema, type RepeatConfig, escalatableActionSchema, type EscalatableAction, type SeverityBand, type BandNotify, type DeliveryTarget, type EmailRecipients, type EmailComposition, type EscalationTier, type ResetConfig, type ApiCallAction, type AutomationAction, type EscalationV2Config } from "./notificationTypes/actions.js";

export { numMeets, severityForValue, type ResolvedTier, resolveTierLadder, updateTierMetSince, sustainedSeverity, leadingRun, rollingAggregate, prepareResponseTimeWindow, triggerWindowPolls, advanceRun, sustainedSeverityByRun, triggerHoldPolls, resetSustainPolls, bandDescent, tierMetSinceChanged, scopeForTrigger, CHANGE_TYPE_ACTIONS, type CompositeLeaf, type TriggerConditionGroup, isTriggerLeaf, type CompositeTrigger, type Trigger, type RuleScope } from "./notificationTypes/triggers.js";

export { SEVERITIES, ALERT_EMAIL_SENT_ACTION, eventFeedsAutomations, type Severity, severityRank, SCOPE_FIELD_OPS, type ScopeConditionRule, type ScopeConditionGroup, scopeConditionSchema, SCOPE_CONDITION_MAX_DEPTH, SCOPE_CONDITION_MAX_RULES, scopeConditionStats, conditionFields, type ScopeConditionAsset, evaluateScopeCondition, scopeSchema, scopeCidrOf } from "./notificationTypes/scopeConditions.js";
