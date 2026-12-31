"use client";

import { useEffect, useRef, useState, type PointerEvent } from "react";
import { BrandSymbol } from "../brand";
import { useDemoStep } from "./workspace-demo";

const events = [
  { title: "Project created", detail: "Studio Launch", status: "Planning", x: 97, y: 199 },
  { title: "Task assigned", detail: "Draft launch checklist · Maya Chen", status: "To do", x: 198, y: 74 },
  { title: "Work in progress", detail: "Maya starts the launch checklist", status: "In progress", x: 463, y: 114 },
  { title: "Task completed", detail: "Draft launch checklist", status: "Done", x: 529, y: 234 },
  { title: "Progress updated", detail: "3 of 4 sample tasks complete", status: "75% complete", x: 426, y: 344 },
] as const;

function OrbitScene({ step }: { step: number }) {
  const scene = useRef<HTMLDivElement>(null);
  const bounds = useRef<DOMRect | null>(null);
  function tilt(event: PointerEvent<HTMLDivElement>) {
    if (!bounds.current || event.pointerType === "touch") return;
    const { x, y, width, height } = bounds.current;
    scene.current?.style.setProperty("--orbit-x", `${((event.clientX - x) / width - 0.5) * 6}deg`);
    scene.current?.style.setProperty("--orbit-y", `${((event.clientY - y) / height - 0.5) * -6}deg`);
  }
  return <div className="orbit-window" aria-hidden="true"
    onPointerEnter={event => {
      if (event.pointerType === "mouse" && window.matchMedia("(prefers-reduced-motion: no-preference)").matches) {
        bounds.current = event.currentTarget.getBoundingClientRect();
      }
    }} onPointerMove={tilt} onPointerLeave={() => {
      bounds.current = null;
      scene.current?.style.removeProperty("--orbit-x");
      scene.current?.style.removeProperty("--orbit-y");
    }}>
    <div className="orbit-scene" ref={scene}>
      <div className="orbit-globe" />
      <svg className="orbit-lines" viewBox="0 0 620 420" fill="none">
        <defs>
          <linearGradient id="orbit-track" x1="71" y1="102" x2="530" y2="318" gradientUnits="userSpaceOnUse">
            <stop stopColor="#10b981" stopOpacity=".16"/><stop offset=".57" stopColor="#9df6c8" stopOpacity=".47"/><stop offset="1" stopColor="#25c184" stopOpacity=".1"/>
          </linearGradient>
          <radialGradient id="orbit-grid"><stop stopColor="#95f4be" stopOpacity=".48"/><stop offset="1" stopColor="#41bb83" stopOpacity=".1"/></radialGradient>
          <pattern id="orbit-stars" width="29" height="29" patternUnits="userSpaceOnUse"><circle cx="4" cy="4" r=".7" fill="#9af4c3" opacity=".28"/></pattern>
          <radialGradient id="orbit-fade"><stop stopColor="white"/><stop offset="1" stopColor="white" stopOpacity="0"/></radialGradient>
          <mask id="orbit-star-mask"><ellipse cx="310" cy="210" rx="310" ry="203" fill="url(#orbit-fade)"/></mask>
        </defs>
        <rect width="620" height="420" fill="url(#orbit-stars)" mask="url(#orbit-star-mask)"/>
        <g stroke="url(#orbit-grid)" opacity=".82" transform="rotate(-13 310 205)">
          <circle cx="310" cy="205" r="146"/>
          <ellipse cx="310" cy="205" rx="58" ry="146"/>
          <ellipse cx="310" cy="205" rx="107" ry="146"/>
          <ellipse cx="310" cy="205" rx="146" ry="51"/>
          <ellipse cx="310" cy="205" rx="146" ry="105"/>
          <path d="M164 205H456M310 59V351"/>
        </g>
        <g stroke="url(#orbit-track)">
          <ellipse cx="310" cy="206" rx="245" ry="95" transform="rotate(-21 310 206)"/>
          <ellipse cx="310" cy="206" rx="251" ry="117" transform="rotate(17 310 206)"/>
          <ellipse cx="310" cy="206" rx="215" ry="152" transform="rotate(-11 310 206)"/>
          <path d="M97 199Q110 99 198 74Q353 34 463 114Q530 157 529 234Q510 306 426 344"/>
        </g>
        {events.map(({ x, y, title }, index) => <g key={title} className="orbit-node" data-active={index === step}>
          <circle cx={x} cy={y} r="11" stroke="#8deeb9" className="orbit-node-ring"/>
          <circle cx={x} cy={y} r="4" fill="#bcefd0"/>
        </g>)}
      </svg>
      <BrandSymbol hero className="orbit-symbol" />
    </div>
  </div>;
}

export function WorkSphereOrbit() {
  const [step, setStep] = useDemoStep();
  const [playing, setPlaying] = useState(false);
  const event = events[step];
  const last = step === events.length - 1;

  useEffect(() => {
    if (!playing) return;
    const motion = window.matchMedia("(prefers-reduced-motion: reduce)");
    const stop = () => setPlaying(false);
    if (motion.matches || last) {
      stop();
      return;
    }
    const timer = window.setTimeout(() => setStep(value => value + 1), 1800);
    motion.addEventListener("change", stop);
    return () => { window.clearTimeout(timer); motion.removeEventListener("change", stop); };
  }, [last, playing, setStep, step]);

  return <figure className="workflow-orbit" aria-label="WorkSphere Orbit">
    <OrbitScene step={step} />
    <figcaption className="orbit-caption">
      <div className="orbit-caption-heading"><span>WorkSphere Orbit</span><span>Illustrative workflow</span></div>
      <div className="orbit-event" aria-live="polite" aria-atomic="true">
        <div className="min-w-0"><strong>{event.title}</strong><p>{event.detail}</p></div>
        <span className="orbit-status">{event.status}</span>
      </div>
      <div className="orbit-controls">
        <div className="orbit-timeline" aria-label="Workflow steps" role="group">{events.map((item, index) =>
          <button key={item.title} type="button" aria-label={item.title} aria-pressed={step === index}
            onClick={() => { setPlaying(false); setStep(index); }}><span aria-hidden="true" /></button>)}</div>
        <button type="button" className="orbit-play" onClick={() => {
          if (last) setStep(0);
          setPlaying(value => !value);
        }}>{playing ? "Pause workflow" : "Play workflow"}</button>
      </div>
    </figcaption>
  </figure>;
}
