export type AutomaticFlightLimits = {
  takeoffSpeedMetersPerSecond: number; climbSpeedMetersPerSecond: number;
  descentSpeedMetersPerSecond: number; landingSpeedMetersPerSecond: number;
  maxAltitudeMeters: number; maxWindMetersPerSecond: number; maxGustMetersPerSecond: number;
  policyVersion: string;
  recoveryEnergyProfile?: RecoveryEnergyProfile | null;
};
export type RecoveryEnergyProfile = {
  measurementReference: string; uavId: string; batteryIdentifier: string; airframeConfiguration: string; measuredAtUtc: string; validUntilUtc: string;
  payloadKg: number; maxWindMetersPerSecond: number; minTemperatureCelsius: number; maxTemperatureCelsius: number;
  usableCapacityWh: number; cruisePowerWatts: number; climbPowerWatts: number; descentPowerWatts: number;
  landingPowerWatts: number; hoverPowerWatts: number; minimumGroundSpeedMetersPerSecond: number;
  returnAltitudeMeters: number; landingDurationSeconds: number; holdDurationSeconds: number; energyMarginFactor: number;
  remainingEnergyCurve: { batteryPercent: number; lowerBoundWh: number }[];
};
export type LandingSiteSurvey = { surveyedAtUtc: string; validUntilUtc: string; groundClear: boolean; approachClear: boolean; evidenceReference: string };
import type { AccountRole } from "@/lib/auth/types";

export type MissionStatus = "Draft" | "Submitted" | "Pending" | "PendingApproval" | "Pending Review" | "Pending Confirm" | "Awaiting Permit" | "Permit Review" | "Approved" | "InProgress" | "Completed" | "Rejected" | "Cancelled";

export type PilotMission = {
  automaticFlightRequested?: boolean;
  automaticFlightLimits?: AutomaticFlightLimits | null;
  id: string;
  createdBy?: string;
  name: string;
  uavName?: string | null;
  description: string | null;
  status: MissionStatus;
  uavId: string | null;
  uavCode: string | null;
  averageSpeedMetersPerSecond: number | null;
  maxSpeedMetersPerSecond: number | null;
  startTime: string | null;
  endTime: string | null;
  createdAt: string;
};

export type PagedResponse<T> = {
  items: T[];
  pageNumber: number;
  pageSize: number;
  totalItems: number;
  totalPages: number;
};

// CapturePhoto is retained only to read historical records; new camera actions are deferred.
export type WaypointAction = "TakeOff" | "FlyThrough" | "Hover" | "CapturePhoto" | "Land" | "Return";
export type MissionFence = { id: string; shape: "Polygon" | "Circle"; vertices?: GeofenceCoordinate[] | null; center?: GeofenceCoordinate | null; radiusMeters?: number | null };
export type PlannedHome = { latitude: number; longitude: number; altitudeMslMeters?: number | null };
export type WaypointNavigation = { missionFences?: MissionFence[] | null; plannedHome?: PlannedHome | null; speedMetersPerSecond?: number | null; holdTimeSeconds?: number | null; acceptanceRadiusMeters?: number | null; passRadiusMeters?: number | null; yawDegrees?: number | null; emergencyLandingCandidate?: boolean; landingGroundAltitudeMeters?: number | null; landingSiteNotes?: string | null; landingSiteSurvey?: LandingSiteSurvey | null };
export type FirmwareParameterSnapshot = { firmwareVersion: string; values: Record<string, number>; observedAtUtc: string; hardwareIdentity?: string | null; source: string };
export type MissionWaypoint = {
  navigation?: WaypointNavigation | null;
  sequenceOrder: number;
  latitude: number;
  longitude: number;
  altitude: number | null;
  actionType: WaypointAction;
};
export type CreateMissionRequest = {
  flightPurpose?: string | null;
  flightPermit?: import("./registry-file").RegistryFile;
  automaticFlightRequested?: boolean;
  automaticFlightLimits?: AutomaticFlightLimits | null;
  operationId?: string;
  expectedPlanHash?: string;
  expectedPendingRequestId?: string | null;
  altitudeReference?: "AGL" | "MSL" | "Relative" | null;
  uavId: string;
  name: string;
  description: string | null;
  averageSpeedMetersPerSecond: number;
  maxSpeedMetersPerSecond: number;
  startTime: string;
  endTime: string;
  waypoints: MissionWaypoint[];
};
export type MissionUpdateSummary = { requiresPilotConfirmation?: boolean; pilotConfirmedBy?: string | null; pilotConfirmedAt?: string | null; id: string; status: string; isInitial: boolean; createdAt: string; actorId: string; actorName?: string | null; reviewedBy?: string | null; reviewedByName?: string | null; reviewedAt?: string | null; reason?: string | null; baseUavName?: string | null; proposedUavName?: string | null; basePlan?: CreateMissionRequest | null; proposedPlan: CreateMissionRequest; validation?: MissionValidationResult | null };
export type MissionDetail = PilotMission & { planHash?: string; altitudeReference?: string | null; pendingUpdate?: MissionUpdateSummary | null; waypoints: MissionWaypoint[]; detailAvailable?: boolean; validation?: MissionValidationResult | null; latestValidation?: MissionValidationResult | null; flightReadiness?: string; preflightValidation?: MissionValidationResult | null };
export type ManagerMission = MissionDetail & {
  createdBy: string;
  uavName: string | null;
  uavStatus: string | null;
  pilotName: string | null;
};
export type MissionValidationResult = {
  id?: string; updateRequestId?: string | null; restrictionRevision?: string; stale?: boolean; incomplete?: boolean; error?: boolean; outcome?: "Pass" | "Fail" | "Incomplete" | "Error"; findings?: { geofenceId: string; revision: number; rule: string; waypointSequence?: number; segmentFrom?: number; segmentTo?: number; reason: string }[]; restrictionEvidence?: { geofenceId: string; revision: number; name: string; restrictionType: "OperationalBoundary" | "Restricted" | "NoFly"; coordinatesJson: string; verticalRule: string; altitudeReference?: string | null; minAltitudeMeters?: number | null; maxAltitudeMeters?: number | null; text: string }[]; missionId?: string | null; stage?: string; checkedAt?: string;
  isValid: boolean; message: string; status?: "Pass" | "Fail" | "Incomplete" | "Error" | "Stale"; issues?: string[]; warnings?: string[];
  weather?: MissionWeather | null;
  battery?: MissionBatteryRisk | null;
};

export type MissionBatteryRisk = {
  status: string;
  riskLevel: string;
  requiresConfirmation: boolean;
  routeDistanceMeters: number;
  estimatedFlightMinutes: number;
  uavMaxFlightTimeMinutes: number | null;
  batteryCapacityMah: number | null;
  batteryVoltage: number | null;
  batteryEnergyWh: number | null;
  baseBatteryPercent: number;
  weatherMultiplier: number;
  weatherAdjustmentPercent: number;
  safetyReservePercent: number;
  requiredBatteryPercent: number;
  message: string;
  reasons: string[];
  warnings: string[];
};

export type DraftAnalysisRequest = {
  uavId: string; name: string; startTime: string; endTime: string | null; waypoints: MissionWaypoint[];
  automatic: boolean | null; limits: AutomaticFlightLimits | null; altitudeReference: string | null;
  cruise: number | null; ceiling: number | null;
};
export type DraftAnalysis = {
  cruiseBasis: string | null; cruise: number | null; ceiling: number | null; estimatedEnd: string | null;
  findings: string[]; weatherStatus: string; provider: string; fetchedAt: string; explanation: string | null;
  windLimit: number | null; gustLimit: number | null; recommendedLimits?: AutomaticFlightLimits | null;
  windAlerts: {
    sequenceOrder: number; isReturnLeg?: boolean; segmentFrom: number | null; segmentTo: number | null;
    estimatedArrivalTime: string | null; forecastTime: string | null;
    windSpeedMetersPerSecond: number | null; windGustMetersPerSecond: number | null; riskLevel: string
  }[];
};

export type MissionWeather = {
  nextRefreshAt?: string | null;
  missionId?: string; updateRequestId?: string | null; status: "Available" | "Partial" | "Unavailable" | "Stale"; provider: string; available: boolean; fetchedAt: string; generatedAt: string; expiresAt: string; flightStartTime?: string | null; flightEndTime?: string | null; overallRisk: string; warnings: string[];
  maxWindMetersPerSecond: number | null; maxGustMetersPerSecond: number | null; maxRainMillimetersPerHour: number | null; thunderstormForecast: boolean;
  waypoints: { isRouteSample?: boolean; isReturnLeg?: boolean; sampleOrder?: number; segmentFrom?: number | null; segmentTo?: number | null; sequenceOrder: number; latitude: number; longitude: number; altitudeMeters: number | null; estimatedArrivalTime: string | null; arrivalTimeReason: string | null; forecastTime: string | null; sourceFetchedAt: string | null; temperatureCelsius: number | null; relativeHumidityPercent: number | null; windSpeedMetersPerSecond: number | null; windDirectionDegrees: number | null; windGustMetersPerSecond: number | null; windReferenceHeightMeters: number; precipitationProbabilityPercent: number | null; precipitationMillimeters: number | null; visibilityMeters: number | null; cloudCoverPercent: number | null; weatherCode: number | null; status: string; riskLevel: string; warnings: string[] }[];
};

export type LiveMission = {
  missionId: string;
  missionName: string;
  missionStatus: string;
  startTime: string | null;
  uavId: string | null;
  uavCode: string | null;
  uavName: string | null;
  pilotId: string;
  pilotName: string | null;
  latitude: number | null;
  longitude: number | null;
  altitudeMeters: number | null;
  groundSpeedMetersPerSecond: number | null;
  batteryPercent: number | null;
  flightMode: string | null;
  armed: boolean;
  missionSequence: number | null;
  lastSeen: string | null;
  connectivityStatus: string;
  dataAgeSeconds: number | null;
  waypointTotal: number;
  progressPercent: number | null;
  executionStartedAt?: string | null;
};

export type MissionTelemetry = {
  altitudeObservedAt?: string | null;
  downwardDistanceMeters?: number | null;
  downwardDistanceObservedAt?: string | null;
  altitudeAglMeters?: number | null;
  altitudeAglObservedAt?: string | null;
  batteryObservedAt?: string | null;
  staleAfterSeconds?: number;
  offlineAfterSeconds?: number;
  detectionDiagnostics?: string[];
  batteryVoltageVolts?: number | null;
  batteryCurrentAmps?: number | null;
  batteryTemperatureCelsius?: number | null;
  batteryConsumedMah?: number | null;
  batteryCellVoltagesVolts?: number[] | null;
  missionId: string;
  missionStatus?: string | null;
  uavId: string | null;
  uavCode: string | null;
  uavName: string | null;
  sourceId: string | null;
  latitude: number | null;
  longitude: number | null;
  altitudeMeters: number | null;
  altitudeMslMeters?: number | null;
  altitudeReference: string | null;
  groundSpeedMetersPerSecond: number | null;
  headingDegrees?: number | null;
  boardTemperatureCelsius?: number | null;
  batteryPercent: number | null;
  flightMode: string | null;
  armed: boolean;
  missionSequence: number | null;
  sourceTimestamp: string | null;
  receivedAt: string | null;
  connectivityStatus: string;
  dataAgeSeconds: number | null;
  isStale: boolean;
  isValid: boolean;
  snapshotKind: string;
  waypointTotal: number;
  progressPercent: number | null;
  executionStartedAt?: string | null;
};

export type IncidentItem = {
  revision: number;
  id: string;
  missionId: string;
  missionName: string;
  uavId: string | null;
  uavCode: string | null;
  uavName: string | null;
  title: string;
  description: string | null;
  type: string;
  severity: string;
  status: string;
  latitude: number | null;
  longitude: number | null;
  createdAt: string;
  acknowledgedAt: string | null;
  resolvedAt: string | null;
};

export type IncidentDetail = IncidentItem & {
  evidence: unknown;
  acknowledgedBy: string | null;
  acknowledgedByName: string | null;
  resolvedBy: string | null;
  resolvedByName: string | null;
  resolutionNotes: string | null;
  sourceTimestamp: string | null;
  receivedAt: string | null;
  appliedRule: string | null;
  threshold: number | null;
};

export type PagedIncidents = {
  items: IncidentItem[];
  totalCount: number;
  pageNumber: number;
  pageSize: number;
  totalPages: number;
};

export type PortalNotification = {
  id: string;
  recipientUserId: string;
  actorUserId: string | null;
  type: string;
  title: string;
  message: string;
  referenceId: string | null;
  referenceType: string | null;
  actionUrl: string | null;
  isRead: boolean;
  readAt: string | null;
  createdAt: string;
};

export type NotificationFeed = {
  unreadCount: number;
  items: PortalNotification[];
};

export type PilotCompletedMissionSummary = {
  missionId: string;
  missionName: string;
  uavCode: string | null;
  startTime: string | null;
  endTime: string | null;
  incidentCount: number;
};

export type PilotApprovalTrackRecord = {
  completedMissionsCount: number;
  totalIncidentsCount: number;
  openIncidentsCount: number;
  recentCompletedMissions: PilotCompletedMissionSummary[];
};

export type ApprovalUavSummary = {
  id: string;
  code: string;
  name: string;
  status: string;
  hasPendingProposal: boolean;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  weightKg: number | null;
  batteryType: string | null;
  batteryCapacityMah: number | null;
  batteryVoltage: number | null;
  batteryCellCount: number | null;
  maxFlightTimeMinutes: number | null;
  maxRangeKm: number | null;
  maxSpeedKmh: number | null;
  maxWindSpeedMps: number | null;
  maxOperatingAltitudeMeters: number | null;
  lastMaintenanceAt: string | null;
  nextMaintenanceAt: string | null;
  totalFlightHours: number;
  totalFlights: number;
};

export type PendingMissionApproval = {
  permitDocumentId?: string | null;
  requiresPilotConfirmation?: boolean;
  proposalAuthorId?: string;
  isInitial: boolean;
  updateRequestId: string;
  currentPlan: CreateMissionRequest;
  proposedPlan: CreateMissionRequest;
  missionId: string;
  missionName: string;
  description: string | null;
  status: string;
  createdAt: string;
  startTime: string | null;
  endTime: string | null;
  pilotId: string;
  pilotName: string | null;
  pilotEmail: string | null;
  uavId: string | null;
  uavCode: string | null;
  uavName: string | null;
  waypointCount: number;
  validationStatus: string;
  validation?: MissionValidationResult | null;
  pilotRecord?: PilotApprovalTrackRecord | null;
  assignedUav?: ApprovalUavSummary | null;
  validationIssues?: string[];
};

export type PagedPendingMissionApprovals = {
  items: PendingMissionApproval[];
  totalCount: number;
  pageNumber: number;
  pageSize: number;
  totalPages: number;
};

export type MissionDecision = {
  missionId: string;
  decision: "Approved" | "Rejected" | string;
  previousStatus: string;
  newStatus: string;
  comment: string | null;
  decidedAt: string;
  decidedBy: string;
};

export type UavStatus = "Pending" | "Active" | "Rejected" | "Inactive" | string;

export type UavReview = { id: string; kind: string; status: string; submittedBy: string | null; submittedByName?: string | null; submittedAt: string | null; baseVersion: number; reviewedBy: string | null; reviewedByName?: string | null; reviewedAt: string | null; reason: string | null; currentAtSubmission: Partial<CreateUavRequest>; proposed: CreateUavRequest };
export type UavReviewState = { registryVersion: number; status: string; hasApprovedInformation: boolean; current: CreateUavRequest; pending: UavReview | null; history: UavReview[]; legacyHistoryUnavailable: boolean };
export type AssignedUav = {
  registryVersion: number; hasPendingProposal: boolean; hasApprovedInformation: boolean;
  firmwareNavigationDefaults?: FirmwareParameterSnapshot | null;
  id: string;
  code: string;
  name: string;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  status: UavStatus;
  pilotId: string;
  pilotName: string;
  weightKg: number | null;
  batteryType: string | null;
  batteryCapacityMah: number | null;
  batteryVoltage: number | null;
  batteryMaxVoltage?: number | null;
  batteryCellCount: number | null;
  maxFlightTimeMinutes: number | null;
  maxRangeKm: number | null;
  maxSpeedKmh: number | null;
  maxWindSpeedMps: number | null;
  maxOperatingAltitudeMeters: number | null;
  purchaseDate: string | null;
  lastMaintenanceAt: string | null;
  nextMaintenanceAt: string | null;
  totalFlightHours: number;
  totalFlights: number;
  imageUrl: string | null;
  imageModerationStatus?: "Rejected" | null;
  imageModeratedAt?: string | null;
  imageModerationReason?: string | null;
  createdAt: string;
};

export type CreateUavRequest = {
  manufacturerDocumentId?: string | null;
  manufacturerDocument?: import("./registry-file").RegistryFile;
  code: string;
  name: string;
  manufacturer: string | null;
  model: string | null;
  serialNumber: string | null;
  weightKg: number | null;
  batteryType: string | null;
  batteryCapacityMah: number | null;
  batteryVoltage: number | null;
  batteryMaxVoltage?: number | null;
  batteryCellCount: number | null;
  maxFlightTimeMinutes: number | null;
  maxRangeKm: number | null;
  maxSpeedKmh: number | null;
  maxWindSpeedMps: number | null;
  maxOperatingAltitudeMeters: number | null;
  purchaseDate: string | null;
};
export type UpdateUavRequest = CreateUavRequest & { expectedVersion: number };

export type FlightHistoryItem = {
  missionId: string; missionName: string; status: string; uavId: string | null;
  uavName: string; uavCode: string; pilotName: string; startTime: string | null;
  endTime: string | null; durationMinutes: number; totalIncidents: number; hasReport: boolean;
  flightStartedAt?: string | null; reportStatus?: string; reportRevision: number | null; telemetryCoverageComplete?: boolean;
};
export type OperationalAnalytics = {
  totalFlights: number; completedFlights: number; abortedOrFailedFlights: number; cancelledMissions?: number;
  totalFlightHours: number; totalDistanceKilometers: number; totalIncidentsRecorded: number;
  successRatePercentage: number | null; completionRateStatus: "Available" | "Unavailable";
  reportsAvailable: number; reportsExcluded: number;
  reportCoveragePercentage: number | null; fromDate: string | null; toDate: string | null;
  uavId: string | null; missionId: string | null;
  completionTrend: Array<{ date: string; totalFlights: number; completedFlights: number; failedOrAbortedFlights: number }>;
  incidentTypeBreakdown: Record<string, number>;
  incidentSeverityBreakdown: Record<string, number>;
  excludedReportReasons: Record<string, number>;
  contract: {
    windowBasis: string; windowTimeZone: string; units: Record<string, string>;
    sourceLinks: Record<string, string>; communicationLossThresholdSeconds: number;
  };
  missingCoverage: {
    validDistanceSegments: number; excludedDistanceSegments: number; excludedGapSeconds: number;
    missingGpsSamples: number; invalidTelemetrySamples: number;
    missionsWithoutValidGpsCoverage: number; missionsWithoutAvailableReport: number;
  };
};
export type FlightTelemetryPoint = {
  latitude: number | null; longitude: number | null; altitude: number | null;
  speed: number | null; batteryLevel: number | null; recordedAt: string | null;
  trackSegmentIndex?: number | null;
};
export type TelemetryEvidenceStatus = "Exact" | "Reconstructed" | "Unavailable";
export type PostFlightTelemetryEvidence = {
  reportId: string;
  revision: number;
  generationStatus: string;
  coveredTelemetryFrom: string | null;
  coveredTelemetryThrough: string | null;
  totalTelemetryRecords: number;
  evidenceStatus: TelemetryEvidenceStatus | string;
  unavailableReason: string | null;
  telemetryGapThresholdSeconds?: number | null;
  samples: FlightTelemetryPoint[];
};
export type PostFlightReport = {
  executionRoute?: { planHash: string; startedAt: string; altitudeReference: string | null; waypoints: Array<{ sequenceOrder: number; latitude: number; longitude: number; altitude: number | null; actionType?: string | null }> } | null;
  reportId: string; missionId: string; missionName: string; missionDescription: string | null;
  status: string; generationStatus: string; revision: number; isCurrent: boolean;
  coveredTelemetryFrom: string | null; coveredTelemetryThrough: string | null;
  generatedAt: string | null; failureReason: string | null;
  generationReason: string | null; uavName: string; uavCode: string; pilotName: string;
  startTime: string | null; endTime: string | null; totalFlightDurationMinutes: number;
  flightDurationSource?: string | null;
  telemetrySampleSpanMinutes?: number | null;
  telemetryCoverageComplete?: boolean | null;
  telemetryGapThresholdSeconds?: number | null;
  maxAltitude: number | null; avgAltitude: number | null; maxSpeed: number | null; avgSpeed: number | null;
  initialBatteryLevel: number | null; finalBatteryLevel: number | null; batteryConsumedPercentage: number | null;
  totalDistanceMeters: number | null; totalTelemetryRecords: number; totalIncidents: number;
  safetyEvaluation: string | null; summary: string | null; notes: string | null; createdAt: string;
};
export type PostFlightIncident = {
  id: string; missionId: string; title: string; description: string | null; severity: string | null;
  type: string; status: string; latitude: number | null; longitude: number | null;
  createdAt: string; acknowledgedAt: string | null; resolvedAt: string | null; resolutionNotes: string | null;
};
export type GeofenceCoordinate = { latitude: number; longitude: number };
export type GeofenceRequest = {
  restrictionType?: "OperationalBoundary" | "Restricted" | "NoFly"; altitudeReference?: "AGL" | "MSL" | "Relative" | null; minAltitudeMeters?: number | null; maxAltitudeMeters?: number | null; name: string; description: string | null; coordinates: GeofenceCoordinate[]
};
export type Geofence = {
  restrictionType?: "OperationalBoundary" | "Restricted" | "NoFly"; verticalRule?: "Unspecified" | "AllAltitudes" | "Band";
  altitudeReference?: string | null; minAltitudeMeters?: number | null; maxAltitudeMeters?: number | null; revision?: number; id: string; name: string; description: string | null; coordinates: GeofenceCoordinate[]; createdAt: string
};
export type SaveGeofenceRequest = { restrictionType?: "OperationalBoundary" | "Restricted" | "NoFly"; verticalRule?: "Unspecified" | "AllAltitudes" | "Band"; altitudeReference?: "AGL" | "MSL" | "Relative" | null; minAltitudeMeters?: number | null; maxAltitudeMeters?: number | null; name: string; description: string | null; coordinates: GeofenceCoordinate[] };

// Matches DroneOps.Application.DTOs.Users.UserProfileResponse.
export type UserProfile = {
  profileVersion: number;
  avatarUrl: string | null;
  id: string;
  fullName: string;
  email: string;
  role: string;
  createdAt: string;
};

// Matches DroneOps.Application.DTOs.Users.UpdateProfileRequest.
export type UpdateProfileRequest = { fullName: string; expectedVersion: number };

export type AiAssessmentRequest = { missionRef: string; missionVersion: number; updateRequestId?: string };
export type MissionSuggestion = {
  id: string;
  pilotId: string;
  prompt: string;
  missionName: string;
  missionPurpose: string;
  suggestedAltitude: number;
  suggestedWaypointCount: number;
  suggestedFlightDuration: number;
  averageSpeedMetersPerSecond: number | null;
  maxSpeedMetersPerSecond: number | null;
  altitudeReference: string;
  automaticFlightRequested: boolean | null;
  riskAssessment: string;
  recommendations: string;
  summary: string;
  createdAt: string;
};
export type BatteryAssessment = {
  status: "MissingData" | "EstimateOnly"; model: string; capacitySource: string;
  configuredCapacityMah: number | null; currentBatteryPercent: number | null; consumedMah: number | null;
  telemetrySourceTimestamp: string | null; estimatedRemainingChargeMah: number | null;
  requiredBatteryPercent: number | null; estimatedRequiredChargeMah: number | null;
  meetsEstimatedRequirement: boolean | null; missingData: string[]; warnings: string[];
  routeDistanceMeters?: number | null; estimatedFlightMinutes?: number | null;
  baseBatteryPercent?: number | null; weatherAdjustmentPercent?: number | null;
  safetyReservePercent?: number | null; reasons?: string[];
};
export type AutomaticRecoveryPolicy = {
  lowBatteryPercent: number;
  criticalBatteryPercent: number;
  landingReservePercent: number;
  horizontalSpeedToleranceMetersPerSecond: number;
  verticalSpeedToleranceMetersPerSecond: number;
  altitudeToleranceMeters: number;
  breachDwellSeconds: number;
  fcVerificationRequired?: boolean;
  executionEnabled?: boolean;
};
export type AiRisk = { category?: string; sourceIncidentIds?: string[]; severity: "Low" | "Moderate" | "High" | "Critical"; title: string; evidence: string; precaution: string };
export type AiAssessment = {
  id: string; missionRef: string; missionVersion: number; provider: string; model: string;
  contextType?: "CurrentMission" | "PendingProposal";
  updateRequestId?: string | null;
  status: "Pending" | "Available" | "Outdated" | "Failed" | "ProviderUnavailable";
  contextHash: string; isOutdated: boolean; outdatedReason: string | null;
  result: {
    automaticFlightLimits?: AutomaticFlightLimits | null; cruiseSpeedMetersPerSecond?: number | null; maxSpeedMetersPerSecond?: number | null; recoveryPolicy?: AutomaticRecoveryPolicy | null; battery?: BatteryAssessment | null; summary: string; risks: AiRisk[]; precautions: string[]; missingData: string[]; disclaimer: string;
    retrieval?: { method: string; featureSchema: string; maximumResults: number; usedFeatures?: string[]; missingFeatures?: string[]; targetFeatures?: Record<string, number | null> };
    historicalFlights?: Array<{ missionId: string; missionName: string; similarityScore: number; componentScores?: Record<string, number>; plannedRoute?: { latitude: number; longitude: number }[]; recordedRoute?: { latitude: number; longitude: number }[]; features: Record<string, number | null>; usedFeatures?: string[]; incidentIds: string[] }>;
  } | null;
  errorCode: string | null; createdAt: string; completedAt: string | null;
};

export type PortalRole = AccountRole;

export type PilotProfile = {
  profileVersion: number;
  userId: string; fullName: string; email: string; createdAt: string;
  pilotId: string; phoneNumber: string | null; dateOfBirth: string | null;
  pilotLicenseNo: string; licenseIssuedDate: string | null;
  licenseExpiredDate: string | null; experienceYears: number;
  flightExperienceDescription: string | null;
  droneType: string | null; droneModel: string | null;
};

export type SimulationWeatherOverrides = {
  windSpeedMps?: number;
  windDirectionDeg?: number;
  windGustMps?: number;
  baroNoiseLevel?: "none" | "light" | "heavy";
  gpsNoiseLevel?: "none" | "light" | "heavy";
  initialBatteryPercent?: number;
  speedup?: number;
};

export type MissionSimulationRequest = {
  updateRequestId?: string | null;
  scenarioMode: "dual" | "forecast" | "counterfactual";
  customWeather?: SimulationWeatherOverrides | null;
};

export type SimulationUavSnapshot = {
  uavId: string | null;
  code: string;
  name: string;
  weightKg: number;
  maxWindSpeedMps: number;
  batteryCapacityMah: number;
  maxFlightTimeMinutes: number;
  cruiseSpeedMps: number;
  maxSpeedMps: number;
};

export type SimulationWeatherPreset = {
  scenarioKey: "forecast" | "counterfactual" | string;
  label: string;
  conditionSummary: "Favorable" | "Adverse" | string;
  weatherProvider: string;
  forecastFetchedAt: string | null;
  forecastAvailable: boolean;
  windSpeedMps: number;
  windDirectionDeg: number;
  windGustMps: number;
  turbulenceIndex: number;
  rainMmPerHour: number | null;
  thunderstormForecast: boolean;
  baroNoiseLevel: "none" | "light" | "heavy" | string;
  gpsNoiseLevel: "none" | "light" | "heavy" | string;
  initialBatteryPercent: number;
  speedup: number;
  sitlParameters: Record<string, number>;
  sitlParamText: string;
};

export type SimulationIncident = {
  timeSeconds: number;
  segmentLabel: string;
  type: string;
  severity: "Critical" | "Warning" | string;
  message: string;
  measuredValue: number | null;
  thresholdValue: number | null;
  unit: string | null;
  latitude: number;
  longitude: number;
  altitudeMeters: number;
};

export type SimulationTrackPoint = {
  timeSeconds: number;
  latitude: number;
  longitude: number;
  altitudeMeters: number;
  batteryPercent: number;
  groundSpeedMps: number;
  tiltDegrees: number;
  deviationMeters: number;
  mode: string;
};

export type SimulationScenarioResult = {
  scenarioKey: "forecast" | "counterfactual" | string;
  label: string;
  outcome: string;
  appliedWeather: SimulationWeatherPreset;
  remainingBatteryPercent: number;
  minBatteryPercent: number;
  simulatedDurationSeconds: number;
  plannedWindowSeconds: number | null;
  scheduleOverrun: boolean;
  plannedDistanceMeters: number;
  simulatedDistanceMeters: number;
  maxPathDeviationMeters: number;
  minGeofenceClearanceMeters: number | null;
  peakWindMps: number;
  maxTiltDegrees: number;
  minGroundSpeedMps: number;
  criticalIncidentCount: number;
  warningIncidentCount: number;
  incidents: SimulationIncident[];
  track: SimulationTrackPoint[];
};

export type SimulationPlannedWaypoint = {
  sequenceOrder: number;
  latitude: number;
  longitude: number;
  altitudeMeters: number;
  actionType: string;
};

export type MissionSimulationResponse = {
  missionId: string;
  updateRequestId: string | null;
  missionName: string;
  missionStatus: string;
  planHash: string;
  engine: string;
  engineNote: string;
  simulatedAt: string;
  recommendation: "Go" | "ConditionalGo" | "NoGo" | "Pending" | string;
  recommendationSummary: string;
  uav: SimulationUavSnapshot;
  forecastPreset: SimulationWeatherPreset;
  counterfactualPreset: SimulationWeatherPreset;
  scenarios: SimulationScenarioResult[];
  plannedWaypoints: SimulationPlannedWaypoint[];
};
