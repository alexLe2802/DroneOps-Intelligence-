"use client";

import { formatVietnamDate } from "@/lib/portal/vietnam-time";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { Account } from "@/lib/auth/types";
import { ApiError } from "@/lib/auth/client";
import { createGeofence, deleteGeofence, getGeofenceRevisions, getGeofence, getGeofences, updateGeofence } from "@/lib/portal/client";
import type { Geofence, GeofenceCoordinate, SaveGeofenceRequest } from "@/lib/portal/types";
import { describeGeofence } from "@/lib/maps/geofences";
import { ModuleEmpty, ModuleError, ModuleLoading } from "../module-state";
import GeofenceEditorMap from "./geofence-editor-map";

import { polygonError } from "@/lib/maps/planning-validation";
import { useUnsavedChanges } from "@/lib/maps/use-unsaved-changes";

type Editor = { restrictionType: "OperationalBoundary" | "Restricted" | "NoFly"; verticalRule: "Unspecified" | "AllAltitudes" | "Band"; altitudeReference: "AGL" | "MSL" | "Relative" | ""; minAltitude: string; maxAltitude: string; mode: "create" | "edit"; id?: string; name: string; description: string; coordinates: GeofenceCoordinate[] };
const errorText = (value: unknown) => value instanceof ApiError || value instanceof Error ? value.message : "Unable to complete this action.";

export default function GeofencesClient({ account }: { account: Account }) {
  const manager = account.role === "operation_manager";
  const [zones, setZones] = useState<Geofence[] | null>(null);
  const [selected, setSelected] = useState<Geofence | null>(null);
  const [error, setError] = useState<unknown>(null);
  const [actionError, setActionError] = useState("");
  const [query, setQuery] = useState("");
  const [editor, setEditor] = useState<Editor | null>(null);
  const pending = useRef(false);
  const selectionRequest = useRef(0);
  const [message, setMessage] = useState("");
  const [busy, setBusy] = useState(false);
  const [revisions, setRevisions] = useState<Awaited<ReturnType<typeof getGeofenceRevisions>> | null>(null);
  const [revisionError, setRevisionError] = useState("");
  const [revisionBusy, setRevisionBusy] = useState(false);
  const selectedId = selected?.id;
  useEffect(() => {
    if (!selectedId) return;
    let active = true;
    void Promise.resolve().then(async () => {
      if (!active) return null;
      setRevisions(null); setRevisionError(""); setRevisionBusy(true);
      return getGeofenceRevisions(selectedId);
    }).then(rows => { if (active) setRevisions(rows); })
      .catch(reason => { if (active) setRevisionError(errorText(reason)); })
      .finally(() => { if (active) setRevisionBusy(false); });
    return () => { active = false; };
  }, [selectedId, selected?.revision]);

  useUnsavedChanges(Boolean(editor));
  function closeEditor() {
    if (!pending.current && window.confirm("Discard your unsaved airspace changes?")) { setEditor(null); setActionError(""); }
  }
  function updatePoint(index: number, key: "latitude" | "longitude", value: string) {
    setEditor(current => current ? { ...current, coordinates: current.coordinates.map((point, i) => i === index ? { ...point, [key]: value === "" ? NaN : Number(value) } : point) } : current);
  }
  const load = useCallback(async () => {
    setError(null);
    try {
      const data = await getGeofences(); setZones(data);
      setSelected(current => current ? data.find(zone => zone.id === current.id) ?? data[0] ?? null : data[0] ?? null);
    } catch (reason) { setError(reason); }
  }, []);
  useEffect(() => {
    let active = true;
    void getGeofences().then(data => {
      if (!active) return;
      setZones(data); setSelected(data[0] ?? null);
    }).catch(reason => { if (active) setError(reason); });
    return () => { active = false; };
  }, []);
  const filtered = useMemo(() => zones?.filter(zone => `${zone.name} ${zone.description ?? ""}`.toLowerCase().includes(query.trim().toLowerCase())) ?? [], [zones, query]);

  async function choose(zone: Geofence) {
    const request = ++selectionRequest.current;
    setSelected(zone); setActionError("");
    try { const detail = await getGeofence(zone.id); if (request === selectionRequest.current) setSelected(detail); }
    catch (reason) { if (request === selectionRequest.current) setActionError(errorText(reason)); }
  }
  function openEdit(zone: Geofence) {
    setEditor({ restrictionType: (zone.restrictionType ?? "Restricted") as Editor["restrictionType"], verticalRule: zone.verticalRule ?? "Unspecified", altitudeReference: (zone.altitudeReference ?? "") as Editor["altitudeReference"], minAltitude: zone.minAltitudeMeters?.toString() ?? "", maxAltitude: zone.maxAltitudeMeters?.toString() ?? "", mode: "edit", id: zone.id, name: zone.name, description: zone.description ?? "", coordinates: zone.coordinates.map(point => ({ ...point })) }); setActionError("");
  }
  async function save() {
    if (!editor || pending.current || !manager) return;
    if (!editor.name.trim()) return setActionError("An airspace name is required.");
    const invalidPolygon = polygonError(editor.coordinates);
    if (invalidPolygon) return setActionError(invalidPolygon);
    const body: SaveGeofenceRequest = { restrictionType: editor.restrictionType, verticalRule: editor.verticalRule, altitudeReference: editor.altitudeReference || null, minAltitudeMeters: editor.minAltitude === "" ? null : Number(editor.minAltitude), maxAltitudeMeters: editor.maxAltitude === "" ? null : Number(editor.maxAltitude), name: editor.name.trim(), description: editor.description.trim() || null, coordinates: editor.coordinates };
    pending.current = true; selectionRequest.current++;
    setBusy(true); setActionError(""); setMessage("");
    try {
      const saved = editor.mode === "edit" && editor.id ? await updateGeofence(editor.id, body) : await createGeofence(body);
      setEditor(null); await load(); setSelected(saved); setMessage("Airspace saved successfully.");
    } catch (reason) { setActionError(errorText(reason)); } finally { pending.current = false; setBusy(false); }
  }
  async function remove(zone: Geofence) {
    if (pending.current || !manager) return;
    if (!window.confirm(`Delete airspace “${zone.name}”? This action cannot be undone.`)) return;
    pending.current = true; selectionRequest.current++;
    setBusy(true); setActionError(""); setMessage("");
    try { await deleteGeofence(zone.id); setSelected(null); await load(); setMessage("Airspace deleted successfully."); }
    catch (reason) { setActionError(errorText(reason)); } finally { pending.current = false; setBusy(false); }
  }

  if (error) return <ModuleError error={error} retry={load} />;
  if (!zones) return <ModuleLoading label="Loading controlled airspace" />;
  return <>
    <header className="module-heading geofence-heading"><div><p className="module-kicker">AIRSPACE / GIS REGISTRY</p><h1>Airspace Management</h1><p>View and manage prohibited and restricted airspace.</p></div>{manager && <button className="module-primary" onClick={() => { setEditor({ restrictionType: "Restricted", verticalRule: "Unspecified", altitudeReference: "", minAltitude: "", maxAltitude: "", mode: "create", name: "", description: "", coordinates: [] }); setActionError(""); }}>+ ADD AIRSPACE</button>}</header>
    {message && <p className="module-success" role="status">{message}</p>}
    <section className="module-toolbar geofence-toolbar"><label>SEARCH AIRSPACE<input value={query} onChange={event => setQuery(event.target.value)} placeholder="Airspace name or description" /></label><span>{filtered.length} / {zones.length} AIRSPACE ZONES</span></section>
    {actionError && !editor && <div className="geofence-action-error" role="alert">{actionError}</div>}
    <div className="geofence-management-layout">
      <section className="geofence-registry-panel">{filtered.length === 0 ? <ModuleEmpty title="No airspace found" message={zones.length ? "Try a different search term." : "No airspace has been configured."} /> : <div className="geofence-registry-list">{filtered.map(zone => { const info = describeGeofence(zone); return <button type="button" className={`geofence-registry-item ${selected?.id === zone.id ? "selected" : ""}`} key={zone.id} disabled={busy} onClick={() => void choose(zone)}><i style={{ backgroundColor: info.color }} /><span><strong>{zone.name}</strong><small>{info.label} · {zone.coordinates.length} vertices</small></span><b>›</b></button>; })}</div>}</section>
      <aside className="geofence-detail-panel">{!selected ? <ModuleEmpty title="Select an airspace zone" message="Select a zone to view its details." /> : (() => { const info = describeGeofence(selected); return <><div className="geofence-detail-title"><div><p className="module-kicker">AIRSPACE RECORD</p><h2>{selected.name}</h2></div><span style={{ color: info.color }}>{info.label}</span></div><dl className="geofence-detail-facts"><div><dt>LIMITS</dt><dd>{info.limitLabel}</dd></div><div><dt>VERTICES</dt><dd>{selected.coordinates.length}</dd></div><div><dt>CREATED</dt><dd>{formatVietnamDate(selected.createdAt)}</dd></div></dl><p className="geofence-description">{selected.description?.replaceAll("Vùng hạn chế bay.", "Restricted airspace.").replaceAll("Vùng giới hạn bay.", "Restricted airspace.").replaceAll("Vùng cấm bay.", "Prohibited airspace.") || "No operational description provided."}</p><div className="coordinate-list">{selected.coordinates.map((point, index) => <code key={`${index}-${point.latitude}-${point.longitude}`}>{String(index + 1).padStart(2, "0")} · {point.latitude.toFixed(6)}, {point.longitude.toFixed(6)}</code>)}</div>{manager && <div className="geofence-detail-actions"><button disabled={busy} onClick={() => openEdit(selected)}>EDIT</button><button className="danger" disabled={busy} onClick={() => void remove(selected)}>DELETE AIRSPACE</button></div>}</>; })()}</aside>
    </div>
    {selected && <section className="module-card geofence-revision-card" aria-label="Restriction revision history">
      <h2>{selected.name} — revision {selected.revision ?? "unavailable"}</h2>
      <p>Effective: current configured revision · {selected.restrictionType ?? "Restricted"} · {selected.verticalRule ?? "Unspecified"} · {selected.altitudeReference ?? "No altitude conversion supplied"}</p>
      <p>This configured restriction applies to new validation. Changed restrictions require fresh validation and review; flights already in progress retain their execution snapshot.</p>
      {revisionBusy ? <p role="status">Loading revision history…</p> : revisionError ? <p role="alert">{revisionError}</p> : !revisions?.length ? <p>No revision history is available.</p> : <table><thead><tr><th>Revision</th><th>Action</th><th>Recorded</th></tr></thead><tbody>{revisions.map(row => <tr key={row.id}><td>{row.revision}</td><td>{row.action}</td><td>{formatVietnamDate(row.recordedAt)}</td></tr>)}</tbody></table>}
    </section>}
    {editor && <div className="geofence-modal-backdrop" onMouseDown={event => { if (event.target === event.currentTarget && !busy) closeEditor(); }}><section className="geofence-editor-modal" role="dialog" aria-modal="true" aria-labelledby="airspace-editor-title"><header><div><p className="module-kicker">AIRSPACE EDITOR</p><h2 id="airspace-editor-title">{editor.mode === "create" ? "Add airspace" : "Edit airspace"}</h2></div><button aria-label="Close" disabled={busy} onClick={closeEditor}>×</button></header><div className="geofence-editor-grid"><fieldset disabled={busy} className="geofence-editor-fields" style={{ border: 0, margin: 0, minWidth: 0 }}><label>RESTRICTION TYPE<select value={editor.restrictionType} onChange={event => setEditor({ ...editor, restrictionType: event.target.value as Editor["restrictionType"] })}><option value="OperationalBoundary">Permitted operational boundary</option><option value="Restricted">Restricted area</option><option value="NoFly">No-fly zone</option></select></label><label>VERTICAL RULE<select value={editor.verticalRule} onChange={event => setEditor({ ...editor, verticalRule: event.target.value as Editor["verticalRule"] })}><option value="Unspecified">Unspecified — clearance cannot be determined</option><option value="AllAltitudes">All altitudes</option><option value="Band">Altitude band</option></select></label><label>ALTITUDE REFERENCE<select value={editor.altitudeReference} onChange={event => setEditor({ ...editor, altitudeReference: event.target.value as Editor["altitudeReference"] })}><option value="">Unbounded / unspecified</option><option value="AGL">AGL</option><option value="MSL">MSL</option><option value="Relative">Relative</option></select></label><label>MINIMUM ALTITUDE (m)<input type="number" value={editor.minAltitude} onChange={event => setEditor({ ...editor, minAltitude: event.target.value })} /></label><label>MAXIMUM ALTITUDE (m)<input type="number" value={editor.maxAltitude} onChange={event => setEditor({ ...editor, maxAltitude: event.target.value })} /></label><label>AIRSPACE NAME<input maxLength={100} value={editor.name} onChange={event => setEditor({ ...editor, name: event.target.value })} /></label><label>DESCRIPTION<textarea value={editor.description} onChange={event => setEditor({ ...editor, description: event.target.value })} /></label><div className="geofence-coordinate-summary"><span>POLYGON COORDINATES</span><strong>{editor.coordinates.length} VERTICES</strong></div><div className="geofence-coordinate-scroll">{editor.coordinates.length === 0 ? <p>Click the map to add vertices.</p> : editor.coordinates.map((point, index) => <div key={index} className="geofence-coordinate-inputs"><span>{index + 1}.</span><label>LAT<input type="number" min="-90" max="90" step="0.000001" value={Number.isFinite(point.latitude) ? point.latitude : ""} onChange={event => updatePoint(index, "latitude", event.target.value)} /></label><label>LON<input type="number" min="-180" max="180" step="0.000001" value={Number.isFinite(point.longitude) ? point.longitude : ""} onChange={event => updatePoint(index, "longitude", event.target.value)} /></label><button aria-label={`Remove vertex ${index + 1}`} onClick={() => setEditor({ ...editor, coordinates: editor.coordinates.filter((_, i) => i !== index) })}>×</button></div>)}</div><div className="geofence-point-actions"><button onClick={() => setEditor({ ...editor, coordinates: [...editor.coordinates, { latitude: 10.8231, longitude: 106.6297 }] })}>ADD VERTEX</button><button disabled={!editor.coordinates.length} onClick={() => setEditor({ ...editor, coordinates: editor.coordinates.slice(0, -1) })}>UNDO LAST VERTEX</button><button disabled={!editor.coordinates.length} onClick={() => setEditor({ ...editor, coordinates: [] })}>CLEAR ALL</button></div></fieldset><GeofenceEditorMap coordinates={editor.coordinates} zones={zones} editingId={editor.id} disabled={busy} onChange={coordinates => setEditor(current => current ? { ...current, coordinates } : current)} /></div>{actionError && <div className="geofence-action-error" role="alert">{actionError}</div>}<footer><span>{editor.coordinates.length >= 3 ? "Minimum vertex count reached." : `Add ${3 - editor.coordinates.length} more vertices.`}</span><div><button disabled={busy} onClick={closeEditor}>CANCEL</button><button className="module-primary" disabled={busy} onClick={() => void save()}>{busy ? "SAVING…" : "SAVE AIRSPACE"}</button></div></footer></section></div>}
  </>;
}
