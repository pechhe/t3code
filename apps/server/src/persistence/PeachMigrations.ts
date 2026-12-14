import Migration0063 from "./Migrations/063_Experiments.ts";
import Migration0064 from "./Migrations/064_AgentPolicySnapshots.ts";
import Migration0065 from "./Migrations/065_ExternalAgentWork.ts";
import Migration0066 from "./Migrations/066_ExperimentWork.ts";
import Migration0067 from "./Migrations/067_AdvisorConsultations.ts";
import Migration0068 from "./Migrations/068_ExperimentEvidence.ts";
import Migration0069 from "./Migrations/069_ScheduledTaskGroupsAndRoles.ts";
import Migration0070 from "./Migrations/070_AgentTaskHandoffs.ts";
import Migration0071 from "./Migrations/071_RunSetupRecords.ts";
import Migration0073 from "./Migrations/073_ReleaseApprovals.ts";
import Migration0077 from "./Migrations/077_ProjectHqRepositorySync.ts";
import Migration0078 from "./Migrations/078_BuildSendBackDeliveries.ts";
import Migration0080 from "./Migrations/080_ThreadCompactAt.ts";
import Migration0081 from "./Migrations/081_DropHandedWorkspaceAttachments.ts";
import Migration0082 from "./Migrations/082_BuildNoteDeliveries.ts";
import Migration0083 from "./Migrations/083_UnboundScheduledTaskDefaultWorkspace.ts";
import Migration0084 from "./Migrations/084_WorkspaceAllocationIntents.ts";
import Migration0085 from "./Migrations/085_BuildDecisionNotes.ts";
import Migration0086 from "./Migrations/086_ProjectHqUnregisteredKey.ts";
import Migration0087 from "./Migrations/087_ScheduledTaskRoleBackfill.ts";
import Migration0089 from "./Migrations/089_HqBuildRecords.ts";
import Migration0091 from "./Migrations/091_ProjectionAggregateIndexes.ts";
import Migration0092 from "./Migrations/092_MaintenanceCandidateIndexes.ts";
import Migration0093 from "./Migrations/093_IntermediateEventCompaction.ts";
import Migration0094 from "./Migrations/094_EventLogWriteIndexes.ts";
import Migration0095 from "./Migrations/095_ProjectionReadIndexes.ts";
import Migration0096 from "./Migrations/096_Champions.ts";
import Migration0097 from "./Migrations/097_ChampionRecovery.ts";
import Migration0108 from "./Migrations/108_WeaveStoredNames.ts";
import Migration0109 from "./Migrations/109_ChampionInvestigations.ts";
import Migration0110 from "./Migrations/110_ExperimentAssignmentThreads.ts";
import Migration0112 from "./Migrations/112_ChampionLearningAnnotations.ts";
import Migration0113 from "./Migrations/113_ArcRunIndex.ts";
import Migration0114 from "./Migrations/114_ChampionJourneys.ts";
import Migration0115 from "./Migrations/115_ScheduledTaskPurpose.ts";
import Migration0116 from "./Migrations/116_BrowserTaskCalls.ts";
import Migration0117 from "./Migrations/117_DelegationModelShadow.ts";
import Migration0118 from "./Migrations/118_ParkedWaitsIndex.ts";
import Migration0119 from "./Migrations/119_SlipJayLandCommandIndex.ts";
import Migration0120 from "./Migrations/120_SettledThreadPruneMarks.ts";
import Migration0121 from "./Migrations/121_AdviceConsultations.ts";
import Migration0130 from "./Migrations/130_ChampionMeasurements.ts";
import Migration0132 from "./Migrations/132_WorkspaceCustody.ts";
import Migration0135 from "./Migrations/135_WorkspaceCustodyStopIdentities.ts";
import Migration0136 from "./Migrations/136_ProviderSessionEventCompaction.ts";
import Migration0137 from "./Migrations/137_ThreadDetailExpiry.ts";
import Migration0138 from "./Migrations/138_ThreadWatchesToWaits.ts";
import Migration0139 from "./Migrations/139_BrowserScriptRuns.ts";
import Migration0147 from "./Migrations/147_ChampionModelDefaults.ts";
import Migration0152 from "./Migrations/152_PausedSubagentIndex.ts";
import Migration0153 from "./Migrations/153_AutonomousRunIndex.ts";
import Migration0154 from "./Migrations/154_DropWeaveForgeRecords.ts";
import Migration0155 from "./Migrations/155_WorkspaceCustodyActiveIndex.ts";
import Migration0156 from "./Migrations/156_BlackholeMemory.ts";
import Migration0157 from "./Migrations/157_ScheduledTaskChampion.ts";
import Migration0158 from "./Migrations/158_ChampionsObserveOnly.ts";
import Migration0159 from "./Migrations/159_ChampionLearningCandidates.ts";
import Migration0177 from "./Migrations/177_BuildArcReviewNotes.ts";
import Migration0192 from "./Migrations/192_ArcRunIndexJsonValid.ts";
import Migration0193 from "./Migrations/193_ParkedWaitsIndexJsonValid.ts";

const peachEntries = [
  [63, "Experiments", Migration0063],
  [64, "AgentPolicySnapshots", Migration0064],
  [65, "ExternalAgentWork", Migration0065],
  [66, "ExperimentWork", Migration0066],
  [67, "AdvisorConsultations", Migration0067],
  [68, "ExperimentEvidence", Migration0068],
  [69, "ScheduledTaskGroupsAndRoles", Migration0069],
  [70, "AgentTaskHandoffs", Migration0070],
  [71, "RunSetupRecords", Migration0071],
  [73, "ReleaseApprovals", Migration0073],
  [77, "ProjectHqRepositorySync", Migration0077],
  [78, "BuildSendBackDeliveries", Migration0078],
  [80, "ThreadCompactAt", Migration0080],
  [81, "DropHandedWorkspaceAttachments", Migration0081],
  [82, "BuildNoteDeliveries", Migration0082],
  [83, "UnboundScheduledTaskDefaultWorkspace", Migration0083],
  [84, "WorkspaceAllocationIntents", Migration0084],
  [85, "BuildDecisionNotes", Migration0085],
  [86, "ProjectHqUnregisteredKey", Migration0086],
  [87, "ScheduledTaskRoleBackfill", Migration0087],
  [89, "HqForgeRecords", Migration0089],
  [91, "ProjectionAggregateIndexes", Migration0091],
  [92, "MaintenanceCandidateIndexes", Migration0092],
  [93, "IntermediateEventCompaction", Migration0093],
  [94, "EventLogWriteIndexes", Migration0094],
  [95, "ProjectionReadIndexes", Migration0095],
  [96, "Champions", Migration0096],
  [97, "ChampionRecovery", Migration0097],
  [108, "WeaveStoredNames", Migration0108],
  [109, "ChampionInvestigations", Migration0109],
  [110, "ExperimentAssignmentThreads", Migration0110],
  [112, "ChampionLearningAnnotations", Migration0112],
  [113, "ArcRunIndex", Migration0113],
  [114, "ChampionJourneys", Migration0114],
  [115, "ScheduledTaskPurpose", Migration0115],
  [116, "BrowserTaskCalls", Migration0116],
  [117, "DelegationModelShadow", Migration0117],
  [118, "ParkedWaitsIndex", Migration0118],
  [119, "SlipJayLandCommandIndex", Migration0119],
  [120, "SettledThreadPruneMarks", Migration0120],
  [121, "AdviceConsultations", Migration0121],
  [130, "ChampionMeasurements", Migration0130],
  [132, "WorkspaceCustody", Migration0132],
  [135, "WorkspaceCustodyStopIdentities", Migration0135],
  [136, "ProviderSessionEventCompaction", Migration0136],
  [137, "ThreadDetailExpiry", Migration0137],
  [138, "ThreadWatchesToWaits", Migration0138],
  [139, "BrowserScriptRuns", Migration0139],
  [147, "ChampionModelDefaults", Migration0147],
  [152, "PausedSubagentIndex", Migration0152],
  [153, "AutonomousRunIndex", Migration0153],
  [154, "DropWeaveForgeRecords", Migration0154],
  [155, "WorkspaceCustodyActiveIndex", Migration0155],
  [156, "BlackholeMemory", Migration0156],
  [157, "ScheduledTaskChampion", Migration0157],
  [158, "ChampionsObserveOnly", Migration0158],
  [159, "ChampionLearningCandidates", Migration0159],
  [177, "BuildArcReviewNotes", Migration0177],
  [192, "ArcRunIndexJsonValid", Migration0192],
  [193, "ParkedWaitsIndexJsonValid", Migration0193],
] as const;

// Upstream IDs are positions in its list, not in a Peach database. Insert the
// reserved Peach slots before assigning ledger IDs, including slots after its old tail.
export function withPeachMigrations<T>(upstream: ReadonlyArray<readonly [number, string, T]>) {
  const ordered: Array<readonly [number, string, T | (typeof peachEntries)[number][2]]> = [
    ...upstream,
  ];
  let previous = 0;
  for (const entry of peachEntries) {
    const id = entry[0];
    if (id <= previous || id > ordered.length + 1)
      throw new Error(`Invalid Peach migration slot ${id}`);
    ordered.splice(id - 1, 0, entry);
    previous = id;
  }
  return ordered.map(([, name, migration], index) => [index + 1, name, migration] as const);
}
