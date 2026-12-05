type DOMRectLike = { x: number; y: number; width: number; height: number };
type GatewayStatus = "starting" | "ready" | "faulted" | "stopping" | "stopped";

interface Window {
  brainGameDesktop: {
    readonly challengeSmokeEnabled: boolean;
    startDrivingStimuli(id: string, bounds: DOMRectLike[], frequencies: number[], levels: number[]): Promise<{ epoch: number; firstFrame: number }>;
    moveDrivingStimuli(id: string, bounds: DOMRectLike[]): void;
    stopDrivingStimuli(id: string): void;
    onDrivingStimulusError(listener: (id: string, reason: string) => void): () => void;
    setWindowAppearance(appearance: { color: string; symbolColor: string }): Promise<void>;
    getGatewayStatus(): Promise<GatewayStatus>;
    getGatewayConnection(): Promise<{ url: string; token: string; protocolVersion: number } | null>;
    restartGateway(): Promise<void>;
    openSessionFolder(sessionId?: string): Promise<void>;
    createChallenge(record: import("../../desktop/main/challengeModel").ChallengeRecord): Promise<import("../../desktop/main/challengeModel").ChallengeRecord>;
    getChallenge(id: string): Promise<import("../../desktop/main/challengeModel").ChallengeRecord>;
    listChallenges(): Promise<{ records: import("../../desktop/main/challengeModel").ChallengeRecord[]; warnings: string[] }>;
    saveChallenge(record: import("../../desktop/main/challengeModel").ChallengeRecord): Promise<import("../../desktop/main/challengeModel").ChallengeRecord>;
    onGatewayStatusChanged(listener: (status: GatewayStatus) => void): () => void;
  };
}
