"use client";

import { useEffect, useRef, useState } from "react";

interface Drone3DModelProps {
  altitude: number;
  thrust: boolean;
}

const ROTOR_DIRECTIONS: Record<string, number> = {
  Rotor_FL: 1,
  Rotor_FR: -1,
  Rotor_RL: -1,
  Rotor_RR: 1,
};

export default function Drone3DModel({ altitude, thrust }: Drone3DModelProps) {
  const containerRef = useRef<HTMLDivElement>(null);
  const altitudeRef = useRef(altitude);
  const thrustRef = useRef(thrust);
  const [error, setError] = useState(false);

  useEffect(() => { altitudeRef.current = altitude; }, [altitude]);
  useEffect(() => { thrustRef.current = thrust; }, [thrust]);

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;

    let cancelled = false;
    let rafId = 0;
    let observer: ResizeObserver | undefined;
    let cleanupScene: (() => void) | undefined;

    void Promise.all([
      import("three"),
      import("three/examples/jsm/loaders/GLTFLoader.js"),
    ]).then(([THREE, { GLTFLoader }]) => {
      if (cancelled || !container) return;

      let renderer: InstanceType<typeof THREE.WebGLRenderer>;
      try {
        renderer = new THREE.WebGLRenderer({ alpha: true, antialias: true, powerPreference: "low-power" });
      } catch {
        setError(true);
        return;
      }

      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.18;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.domElement.className = "drone-3d-canvas";
      renderer.domElement.setAttribute("role", "img");
      renderer.domElement.setAttribute(
        "aria-label",
        "Interactive 3D FPV racing quadcopter model; drag vertically or use altitude slider below",
      );
      container.appendChild(renderer.domElement);

      const scene = new THREE.Scene();
      const camera = new THREE.PerspectiveCamera(34, 1, 0.1, 25);
      camera.position.set(0, 1.05, 3.05);
      camera.lookAt(0, 0, 0);

      const hemiLight = new THREE.HemisphereLight(0xf1f7ff, 0x334155, 1.45);
      scene.add(hemiLight);

      const keyLight = new THREE.DirectionalLight(0xffffff, 2.2);
      keyLight.position.set(3, 5, 4);
      scene.add(keyLight);

      const rimLight = new THREE.DirectionalLight(0x93c5fd, 1.25);
      rimLight.position.set(-4, 2, -3);
      scene.add(rimLight);

      const fillLight = new THREE.DirectionalLight(0xffffff, 0.75);
      fillLight.position.set(0, -1, 3);
      scene.add(fillLight);

      const pivot = new THREE.Group();
      scene.add(pivot);

      const rotors: Array<{ node: InstanceType<typeof THREE.Object3D>; dir: number }> = [];
      const reducedMotion = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
      let rotorSpeed = thrustRef.current ? 30 : 0;
      let currentOffsetY = ((altitudeRef.current - 150) / 70) * 0.28;
      let lastTime = performance.now();
      let elapsed = 0;

      const resize = () => {
        if (!container || cancelled) return;
        const width = Math.max(container.clientWidth, 1);
        const height = Math.max(container.clientHeight, 1);
        camera.aspect = width / height;
        camera.updateProjectionMatrix();
        renderer.setSize(width, height, false);
      };

      observer = new ResizeObserver(resize);
      observer.observe(container);
      resize();

      const animate = (now: number) => {
        if (cancelled) return;
        const dt = Math.min((now - lastTime) / 1000, 0.05);
        lastTime = now;
        elapsed += dt;

        const targetOffsetY = ((altitudeRef.current - 150) / 70) * 0.28;
        currentOffsetY += (targetOffsetY - currentOffsetY) * Math.min(1, dt * 8);

        if (reducedMotion) {
          pivot.position.y = currentOffsetY;
          pivot.rotation.set(0.08, 0.52, 0);
        } else {
          const targetSpeed = thrustRef.current ? 34 : 1.5;
          rotorSpeed += (targetSpeed - rotorSpeed) * Math.min(1, dt * 4);
          for (const rotor of rotors) {
            rotor.node.rotation.y += rotor.dir * rotorSpeed * dt;
          }
          const bob = Math.sin(elapsed * 2.1) * (thrustRef.current ? 0.045 : 0.015);
          pivot.position.y = currentOffsetY + bob;
          pivot.rotation.y = 0.52 + Math.sin(elapsed * 0.55) * 0.3;
          pivot.rotation.x = 0.09 + Math.sin(elapsed * 1.3) * 0.025;
          pivot.rotation.z = Math.cos(elapsed * 1.1) * 0.028;
        }

        renderer.render(scene, camera);
        rafId = requestAnimationFrame(animate);
      };

      const loader = new GLTFLoader();
      loader.load(
        "/models/fpv-racing-drone.glb",
        gltf => {
          if (cancelled) return;
          const model = gltf.scene;
          const box = new THREE.Box3().setFromObject(model);
          const size = new THREE.Vector3();
          const center = new THREE.Vector3();
          box.getSize(size);
          box.getCenter(center);

          const maxDim = Math.max(size.x, size.y, size.z, 0.001);
          const scale = 2.05 / maxDim;
          model.scale.setScalar(scale);
          model.position.set(-center.x * scale, -center.y * scale, -center.z * scale);

          model.traverse(obj => {
            if (obj.name in ROTOR_DIRECTIONS) {
              rotors.push({ node: obj, dir: ROTOR_DIRECTIONS[obj.name] });
            }
          });

          pivot.add(model);
          lastTime = performance.now();
          rafId = requestAnimationFrame(animate);
        },
        undefined,
        () => {
          if (!cancelled) setError(true);
        },
      );

      cleanupScene = () => {
        cancelAnimationFrame(rafId);
        observer?.disconnect();
        scene.traverse(obj => {
          if ("geometry" in obj && obj.geometry && typeof (obj.geometry as { dispose?: () => void }).dispose === "function") {
            (obj.geometry as { dispose: () => void }).dispose();
          }
          if ("material" in obj && obj.material) {
            const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
            for (const m of mats) {
              if (m && typeof (m as { dispose?: () => void }).dispose === "function") {
                (m as { dispose: () => void }).dispose();
              }
            }
          }
        });
        renderer.dispose();
        renderer.domElement.remove();
      };
    }).catch(() => {
      if (!cancelled) setError(true);
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(rafId);
      observer?.disconnect();
      cleanupScene?.();
    };
  }, []);

  if (error) {
    return (
      <div className="drone-3d-fallback" role="img" aria-label="3D drone preview unavailable">
        3D preview unavailable
      </div>
    );
  }

  return <div ref={containerRef} className="drone-3d-stage" />;
}
