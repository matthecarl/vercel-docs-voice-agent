"use client"

import React, { useEffect, useRef } from "react"
import { AudioDancerComponentProps } from "../types"

export default function AudioDancerComponent({
    localStream,
    remoteStream,
    isMobile = false,
}: AudioDancerComponentProps) {
    const svgRef = useRef<SVGSVGElement | null>(null)
    const containerRef = useRef<HTMLDivElement | null>(null)

    // Use a ref to store AudioContext to prevent recreation on each render
    const audioContextRef = useRef<AudioContext | null>(null)
    const analyserRef = useRef<AnalyserNode | null>(null)
    const sourcesRef = useRef<MediaStreamAudioSourceNode[]>([])

    useEffect(() => {
        if (!localStream && !remoteStream) return

        // Only create AudioContext once or reuse existing one
        if (!audioContextRef.current) {
            audioContextRef.current = new (window.AudioContext || window.AudioContext)()
        }

        // Create analyser if needed
        if (!analyserRef.current) {
            analyserRef.current = audioContextRef.current.createAnalyser()
            analyserRef.current.fftSize = 2048
            analyserRef.current.smoothingTimeConstant = 0.8
        }

        const analyser = analyserRef.current
        const audioCtx = audioContextRef.current
        const dataArray = new Uint8Array(analyser.frequencyBinCount)

        // Disconnect any previous sources
        sourcesRef.current.forEach((source) => source.disconnect())
        sourcesRef.current = []

        // Connect local and/or remote streams to the analyser
        if (localStream) {
            const source = audioCtx.createMediaStreamSource(localStream)
            source.connect(analyser)
            sourcesRef.current.push(source)
        }
        if (remoteStream) {
            const source = audioCtx.createMediaStreamSource(remoteStream)
            source.connect(analyser)
            sourcesRef.current.push(source)
        }

        // Get all SVG path elements (bubbles) and assign random frequency bands
        const svgElement = svgRef.current
        if (!svgElement) return
        const bubblePaths = svgElement.querySelectorAll("path")
        const bandIndices = Array.from({ length: bubblePaths.length }, () =>
            Math.floor(Math.random() * analyser.frequencyBinCount),
        )

        // Animation loop to scale bubbles
        let frameId: number
        const animate = () => {
            frameId = requestAnimationFrame(animate)
            analyser.getByteFrequencyData(dataArray)
            bubblePaths.forEach((path, i) => {
                const amplitude = dataArray[bandIndices[i]]
                // Limit scale to avoid excessive scaling that might cause clipping
                // Use smaller scale factor for mobile to keep animations within bounds
                const scaleFactor = isMobile ? 0.2 : 0.4
                const scale = 1 + (amplitude / 255) * scaleFactor
                // Scale the path around its center
                path.style.transform = `scale(${scale})`
                path.style.transformOrigin = "center center"
                path.style.transformBox = "fill-box"
                // Ensure paths don't get clipped during animation
                path.style.overflow = "visible"
                path.style.display = "block"
            })
        }
        frameId = requestAnimationFrame(animate)

        // Cleanup on unmount or props change
        return () => {
            cancelAnimationFrame(frameId)
            sourcesRef.current.forEach((src) => src.disconnect())
        }
    }, [localStream, remoteStream])

    // Add a final cleanup when component unmounts
    useEffect(() => {
        return () => {
            if (analyserRef.current) {
                analyserRef.current.disconnect()
            }

            if (audioContextRef.current) {
                audioContextRef.current.close()
            }

            sourcesRef.current.forEach((source) => source.disconnect())
            sourcesRef.current = []
        }
    }, [])

    // Define sizes based on mobile or desktop
    const svgSize = isMobile ? 120 : 235
    const viewBoxPadding = isMobile ? 20 : 15
    const viewBoxSize = isMobile ? 205 : 235

    return (
        <div
            ref={containerRef}
            className="flex h-full w-full items-center justify-center text-[var(--ds-gray-1000)]"
            style={{ minWidth: `${svgSize}px` }}
        >
            <svg
                ref={svgRef}
                width={svgSize}
                height={svgSize}
                viewBox={`-${viewBoxPadding} -${viewBoxPadding} ${viewBoxSize} ${viewBoxSize}`}
                fill="none"
                xmlns="http://www.w3.org/2000/svg"
                style={{ overflow: "visible", display: "block" }}
            >
                {/* Voice level bars: each bar scales with one audio frequency band */}
                <path d="M8 70h24v60h-24Z" fill="currentColor" />
                <path d="M48 45h24v110h-24Z" fill="currentColor" />
                <path d="M88 25h24v150h-24Z" fill="currentColor" />
                <path d="M128 45h24v110h-24Z" fill="currentColor" />
                <path d="M168 70h24v60h-24Z" fill="currentColor" />
            </svg>
        </div>
    )
}
