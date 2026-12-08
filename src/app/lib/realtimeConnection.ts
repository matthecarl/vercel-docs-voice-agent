import { RefObject } from "react"
import { createWebRtcMicrophoneGate, type WebRtcMicrophoneGate } from "./webrtcMicrophoneGate"

export type RealtimeConnectionStage =
    | "session_requested"
    | "session_received"
    | "requesting_microphone"
    | "microphone_received"
    | "exchanging_sdp"
    | "answer_received"
    | "waiting_for_data_channel"
    | "data_channel_open"

export async function createRealtimeConnection(
    EPHEMERAL_KEY: string,
    audioElement: RefObject<HTMLAudioElement | null>,
    signal: AbortSignal,
    onMessage: (event: MessageEvent) => void,
    onRemoteStream: (stream: MediaStream) => void,
    onStage: (stage: RealtimeConnectionStage) => void,
    onBufferedSpeech?: () => void,
): Promise<{ pc: RTCPeerConnection; dc: RTCDataChannel; localStream: MediaStream; microphone: WebRtcMicrophoneGate }> {
    let pc: RTCPeerConnection | null = null;
    let ms: MediaStream | null = null;
    let microphone: WebRtcMicrophoneGate | undefined;
    const cleanup = () => {
        microphone?.close();
        ms?.getTracks().forEach((track) => track.stop());
        pc?.close();
    };
    signal.addEventListener("abort", cleanup, { once: true });
    try {
        signal.throwIfAborted();
        pc = new RTCPeerConnection();

        pc.ontrack = (e) => {
            if (e.streams[0]) microphone?.setRemotePlaybackStream(e.streams[0]);
            onRemoteStream(e.streams[0]);
            if (audioElement.current) {
                audioElement.current.srcObject = e.streams[0];
            }
        };

        onStage("requesting_microphone");
        ms = await navigator.mediaDevices.getUserMedia({ audio: true });
        signal.throwIfAborted();
        microphone = await createWebRtcMicrophoneGate(ms, signal, onBufferedSpeech);
        signal.throwIfAborted();
        onStage("microphone_received");

        pc.addTrack(microphone.track);

        const dc = pc.createDataChannel("oai-events");
        dc.addEventListener("message", onMessage);

        const offer = await pc.createOffer();
        await pc.setLocalDescription(offer);

        onStage("exchanging_sdp");
        const sdpResponse = await fetch("https://api.openai.com/v1/realtime/calls", {
            method: "POST",
            signal,
            body: offer.sdp,
            headers: {
                Authorization: `Bearer ${EPHEMERAL_KEY}`,
                "Content-Type": "application/sdp",
            },
        });
        if (!sdpResponse.ok) {
            const detail = await sdpResponse.json().catch(() => null);
            throw new Error(detail?.error?.message || `Voice connection failed (HTTP ${sdpResponse.status}).`);
        }

        const answerSdp = await sdpResponse.text();
        onStage("answer_received");
        await pc.setRemoteDescription({ type: "answer", sdp: answerSdp });
        onStage("waiting_for_data_channel");

        return { pc, dc, localStream: ms, microphone };
    } catch (error) {
        cleanup();
        throw error;
    } finally {
        signal.removeEventListener("abort", cleanup);
    }
}
