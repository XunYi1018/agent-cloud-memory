import { nowIso } from "../security/crypto.ts";
import { scanForSecrets } from "../security/dlp.ts";
import type {
	AppEnv,
	AssetKind,
	AuthPrincipal,
	DeviceStatus,
	DeviceType,
	InventoryAsset,
	InventoryNode,
} from "../types.ts";
import { ensureSchema } from "./schema.ts";

interface RawNodeRow {
	device_id: string;
	display_name: string;
	device_type: DeviceType;
	os: string;
	tailscale_name: string;
	specs_summary: string;
	status: DeviceStatus;
	capabilities_json: string;
	agents_json: string;
	local_roots_json: string;
	notes: string;
	last_heartbeat_at: string;
	updated_at: string;
}

interface RawAssetRow {
	asset_id: string;
	kind: AssetKind;
	name: string;
	owner_device_id: string;
	location_ref: string;
	what_it_can_do: string;
	constraints: string;
	tags_json: string;
	status: "active" | "archived" | "planned";
	updated_at: string;
}

export interface UpsertDeviceInput {
	device_id: string;
	display_name: string;
	device_type: DeviceType;
	os?: string;
	tailscale_name?: string;
	specs_summary?: string;
	status?: DeviceStatus;
	capabilities?: string[];
	agents?: string[];
	local_roots?: string[];
	notes?: string;
}

export interface UpsertAssetInput {
	asset_id: string;
	kind: AssetKind;
	name: string;
	owner_device_id?: string;
	location_ref?: string;
	what_it_can_do: string;
	constraints?: string;
	tags?: string[];
	status?: "active" | "archived" | "planned";
}

function parseArr(raw: string): string[] {
	try {
		const parsed = JSON.parse(raw);
		return Array.isArray(parsed) ? parsed.map(String) : [];
	} catch {
		return [];
	}
}

function rowToNode(r: RawNodeRow): InventoryNode {
	return {
		device_id: r.device_id,
		display_name: r.display_name,
		device_type: r.device_type,
		os: r.os,
		tailscale_name: r.tailscale_name,
		specs_summary: r.specs_summary,
		status: r.status,
		capabilities: parseArr(r.capabilities_json),
		agents: parseArr(r.agents_json),
		local_roots: parseArr(r.local_roots_json),
		notes: r.notes,
		last_heartbeat_at: r.last_heartbeat_at,
		updated_at: r.updated_at,
	};
}

function rowToAsset(r: RawAssetRow): InventoryAsset {
	return {
		asset_id: r.asset_id,
		kind: r.kind,
		name: r.name,
		owner_device_id: r.owner_device_id,
		location_ref: r.location_ref,
		what_it_can_do: r.what_it_can_do,
		constraints: r.constraints,
		tags: parseArr(r.tags_json),
		status: r.status,
		updated_at: r.updated_at,
	};
}

export async function listInventory(
	env: AppEnv,
	filters: { device_id?: string; kind?: AssetKind; include_archived?: boolean } = {},
): Promise<{
	devices: InventoryNode[];
	assets: InventoryAsset[];
}> {
	await ensureSchema(env.DB);
	const hub = env.HUB.getByName("personal-hub");

	const [nodesRes, assetsRes, livePresence] = await Promise.all([
		filters.device_id
			? env.DB.prepare("SELECT * FROM inventory_nodes WHERE device_id = ?")
					.bind(filters.device_id)
					.all<RawNodeRow>()
			: env.DB.prepare("SELECT * FROM inventory_nodes ORDER BY device_type ASC, device_id ASC").all<RawNodeRow>(),
		(async () => {
			const conds: string[] = [];
			const params: unknown[] = [];
			if (!filters.include_archived) {
				conds.push("status = 'active'");
			}
			if (filters.device_id) {
				conds.push("owner_device_id = ?");
				params.push(filters.device_id);
			}
			if (filters.kind) {
				conds.push("kind = ?");
				params.push(filters.kind);
			}
			const where = conds.length ? `WHERE ${conds.join(" AND ")}` : "";
			return env.DB.prepare(`SELECT * FROM inventory_assets ${where} ORDER BY kind ASC, name ASC`)
				.bind(...params)
				.all<RawAssetRow>();
		})(),
		hub.listPresence().catch(() => []),
	]);

	const presenceMap = new Map(livePresence.map((p) => [p.device_id, p]));
	const nowMs = Date.now();

	const devices = (nodesRes.results ?? []).map((r) => {
		const node = rowToNode(r);
		const live = presenceMap.get(node.device_id);
		if (live && Date.parse(live.last_seen_at) >= Date.parse(node.last_heartbeat_at)) {
			node.last_heartbeat_at = live.last_seen_at;
			node.status = live.status;
		}
		// 若非 cloud 节点超过 24 小时无心跳，展示层自动降级提示为 idle（超过 72 小时标 offline）
		if (node.device_type !== "cloud" && node.status === "online") {
			const ageHours = (nowMs - Date.parse(node.last_heartbeat_at)) / 3_600_000;
			if (ageHours > 72) node.status = "offline";
			else if (ageHours > 24) node.status = "idle";
		}
		return node;
	});

	return {
		devices,
		assets: (assetsRes.results ?? []).map(rowToAsset),
	};
}

export async function upsertDevice(
	env: AppEnv,
	principal: AuthPrincipal,
	input: UpsertDeviceInput,
): Promise<{ ok: true; device: InventoryNode; rev: number } | { ok: false; error: string }> {
	if (principal.role === "readonly") {
		return { ok: false, error: "只读令牌禁止修改设备注册表" };
	}
	const dlp = scanForSecrets([
		input.display_name,
		input.specs_summary,
		input.notes,
		...(input.capabilities ?? []),
		...(input.local_roots ?? []),
	]);
	if (dlp.blocked) {
		return {
			ok: false,
			error: `DLP 安全拦截：设备信息中疑似包含敏感凭据（${dlp.findings.map((f) => f.rule).join(", ")}）`,
		};
	}

	await ensureSchema(env.DB);
	const now = nowIso();
	const existing = await env.DB.prepare("SELECT * FROM inventory_nodes WHERE device_id = ?")
		.bind(input.device_id.trim())
		.first<RawNodeRow>();

	const merged: InventoryNode = {
		device_id: input.device_id.trim(),
		display_name: input.display_name.trim(),
		device_type: input.device_type,
		os: input.os ?? existing?.os ?? "",
		tailscale_name: input.tailscale_name ?? existing?.tailscale_name ?? "",
		specs_summary: input.specs_summary ?? existing?.specs_summary ?? "",
		status: input.status ?? existing?.status ?? "online",
		capabilities: input.capabilities ?? (existing ? parseArr(existing.capabilities_json) : []),
		agents: input.agents ?? (existing ? parseArr(existing.agents_json) : []),
		local_roots: input.local_roots ?? (existing ? parseArr(existing.local_roots_json) : []),
		notes: input.notes ?? existing?.notes ?? "",
		last_heartbeat_at: now,
		updated_at: now,
	};

	await env.DB.prepare(
		`INSERT INTO inventory_nodes
		 (device_id, display_name, device_type, os, tailscale_name, specs_summary, status,
		  capabilities_json, agents_json, local_roots_json, notes, last_heartbeat_at, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(device_id) DO UPDATE SET
		   display_name = excluded.display_name,
		   device_type = excluded.device_type,
		   os = excluded.os,
		   tailscale_name = excluded.tailscale_name,
		   specs_summary = excluded.specs_summary,
		   status = excluded.status,
		   capabilities_json = excluded.capabilities_json,
		   agents_json = excluded.agents_json,
		   local_roots_json = excluded.local_roots_json,
		   notes = excluded.notes,
		   last_heartbeat_at = excluded.last_heartbeat_at,
		   updated_at = excluded.updated_at`,
	)
		.bind(
			merged.device_id,
			merged.display_name,
			merged.device_type,
			merged.os,
			merged.tailscale_name,
			merged.specs_summary,
			merged.status,
			JSON.stringify(merged.capabilities),
			JSON.stringify(merged.agents),
			JSON.stringify(merged.local_roots),
			merged.notes,
			merged.last_heartbeat_at,
			merged.updated_at,
		)
		.run();

	const hub = env.HUB.getByName("personal-hub");
	const hb = await hub.recordHeartbeat(merged.device_id, principal.agentId, merged.status, merged.specs_summary);

	return { ok: true, device: merged, rev: hb.rev };
}

export async function recordDeviceHeartbeat(
	env: AppEnv,
	principal: AuthPrincipal,
	input: {
		device_id?: string;
		status?: DeviceStatus;
		specs_summary?: string;
		capabilities?: string[];
		agents?: string[];
		local_roots?: string[];
	},
): Promise<{ ok: true; device_id: string; status: DeviceStatus; rev: number; last_heartbeat_at: string } | { ok: false; error: string }> {
	if (principal.role === "readonly") {
		return { ok: false, error: "只读令牌禁止上报心跳" };
	}
	const deviceId = (input.device_id?.trim() || principal.deviceId).trim();
	const status: DeviceStatus = input.status ?? "online";
	const dlp = scanForSecrets([
		input.specs_summary,
		...(input.capabilities ?? []),
		...(input.local_roots ?? []),
	]);
	if (dlp.blocked) {
		return { ok: false, error: `DLP 安全拦截：心跳负载疑似含敏感凭据` };
	}

	await ensureSchema(env.DB);
	const now = nowIso();
	const existing = await env.DB.prepare("SELECT * FROM inventory_nodes WHERE device_id = ?")
		.bind(deviceId)
		.first<RawNodeRow>();

	if (existing) {
		await env.DB.prepare(
			`UPDATE inventory_nodes
			 SET status = ?,
			     specs_summary = COALESCE(?, specs_summary),
			     capabilities_json = COALESCE(?, capabilities_json),
			     agents_json = COALESCE(?, agents_json),
			     local_roots_json = COALESCE(?, local_roots_json),
			     last_heartbeat_at = ?,
			     updated_at = ?
			 WHERE device_id = ?`,
		)
			.bind(
				status,
				input.specs_summary ?? null,
				input.capabilities ? JSON.stringify(input.capabilities) : null,
				input.agents ? JSON.stringify(input.agents) : null,
				input.local_roots ? JSON.stringify(input.local_roots) : null,
				now,
				now,
				deviceId,
			)
			.run();
	} else {
		await env.DB.prepare(
			`INSERT INTO inventory_nodes
			 (device_id, display_name, device_type, specs_summary, status, capabilities_json, agents_json, local_roots_json, last_heartbeat_at, updated_at)
			 VALUES (?, ?, 'pc', ?, ?, ?, ?, ?, ?, ?)`,
		)
			.bind(
				deviceId,
				deviceId,
				input.specs_summary ?? "",
				status,
				JSON.stringify(input.capabilities ?? []),
				JSON.stringify(input.agents ?? [principal.agentId]),
				JSON.stringify(input.local_roots ?? []),
				now,
				now,
			)
			.run();
	}

	const hub = env.HUB.getByName("personal-hub");
	const hb = await hub.recordHeartbeat(deviceId, principal.agentId, status, input.specs_summary ?? "");
	return { ok: true, device_id: deviceId, status, rev: hb.rev, last_heartbeat_at: hb.last_seen_at };
}

export async function upsertAsset(
	env: AppEnv,
	principal: AuthPrincipal,
	input: UpsertAssetInput,
): Promise<{ ok: true; asset: InventoryAsset; rev: number } | { ok: false; error: string }> {
	if (principal.role === "readonly") {
		return { ok: false, error: "只读令牌禁止修改资产能力目录" };
	}
	const dlp = scanForSecrets([
		input.name,
		input.location_ref,
		input.what_it_can_do,
		input.constraints,
		...(input.tags ?? []),
	]);
	if (dlp.blocked) {
		return {
			ok: false,
			error: `DLP 安全拦截：资产信息疑似包含敏感凭据（${dlp.findings.map((f) => f.rule).join(", ")}）`,
		};
	}

	await ensureSchema(env.DB);
	const now = nowIso();
	const asset: InventoryAsset = {
		asset_id: input.asset_id.trim(),
		kind: input.kind,
		name: input.name.trim(),
		owner_device_id: (input.owner_device_id ?? "cloud").trim(),
		location_ref: (input.location_ref ?? "").trim(),
		what_it_can_do: input.what_it_can_do.trim(),
		constraints: (input.constraints ?? "").trim(),
		tags: input.tags ?? [],
		status: input.status ?? "active",
		updated_at: now,
	};

	await env.DB.prepare(
		`INSERT INTO inventory_assets
		 (asset_id, kind, name, owner_device_id, location_ref, what_it_can_do, constraints, tags_json, status, updated_at)
		 VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
		 ON CONFLICT(asset_id) DO UPDATE SET
		   kind = excluded.kind,
		   name = excluded.name,
		   owner_device_id = excluded.owner_device_id,
		   location_ref = excluded.location_ref,
		   what_it_can_do = excluded.what_it_can_do,
		   constraints = excluded.constraints,
		   tags_json = excluded.tags_json,
		   status = excluded.status,
		   updated_at = excluded.updated_at`,
	)
		.bind(
			asset.asset_id,
			asset.kind,
			asset.name,
			asset.owner_device_id,
			asset.location_ref,
			asset.what_it_can_do,
			asset.constraints,
			JSON.stringify(asset.tags),
			asset.status,
			asset.updated_at,
		)
		.run();

	const hub = env.HUB.getByName("personal-hub");
	const ev = await hub.publishEvent({
		eventType: "inventory.asset_updated",
		scope: `device:${asset.owner_device_id}`,
		targetId: asset.asset_id,
		deviceId: principal.deviceId,
		agentId: principal.agentId,
		summary: `更新资产 [${asset.kind}] ${asset.name}`,
	});

	return { ok: true, asset, rev: ev.rev };
}

export async function removeAsset(
	env: AppEnv,
	principal: AuthPrincipal,
	assetId: string,
	hardDelete = false,
): Promise<{ ok: true; removed: boolean } | { ok: false; error: string }> {
	if (principal.role === "readonly") {
		return { ok: false, error: "只读令牌禁止移除资产" };
	}
	await ensureSchema(env.DB);
	const res = hardDelete
		? await env.DB.prepare("DELETE FROM inventory_assets WHERE asset_id = ?").bind(assetId).run()
		: await env.DB.prepare("UPDATE inventory_assets SET status = 'archived', updated_at = ? WHERE asset_id = ?")
				.bind(nowIso(), assetId)
				.run();
	return { ok: true, removed: (res.meta.changes ?? 0) > 0 };
}

/** 渲染 L0.5 设备与能力速览（默认紧凑模式供 memory_bootstrap 省 Token 注入；detailed=true 返回全量描述） */
export async function buildCapabilityOverview(
	env: AppEnv,
	opts: { detailed?: boolean } = {},
): Promise<{
	devices: Array<{
		device_id: string;
		display_name: string;
		status: DeviceStatus;
		agents: string[];
		specs?: string;
		capabilities?: string[];
	}>;
	assets_by_kind: Record<
		string,
		Array<{ name: string; device: string; can_do?: string; location?: string }>
	>;
}> {
	const { devices, assets } = await listInventory(env, { include_archived: false });
	const detailed = Boolean(opts.detailed);
	const assetsByKind: Record<
		string,
		Array<{ name: string; device: string; can_do?: string; location?: string }>
	> = {};
	for (const a of assets) {
		const bucket = assetsByKind[a.kind] ?? [];
		bucket.push(
			detailed
				? {
						name: a.name,
						device: a.owner_device_id,
						can_do: a.what_it_can_do,
						location: a.location_ref,
					}
				: {
						name: a.name,
						device: a.owner_device_id,
					},
		);
		assetsByKind[a.kind] = bucket;
	}
	return {
		devices: devices.map((d) =>
			detailed
				? {
						device_id: d.device_id,
						display_name: d.display_name,
						status: d.status,
						specs: d.specs_summary,
						agents: d.agents,
						capabilities: d.capabilities,
					}
				: {
						device_id: d.device_id,
						display_name: d.display_name,
						status: d.status,
						agents: d.agents,
					},
		),
		assets_by_kind: assetsByKind,
	};
}
