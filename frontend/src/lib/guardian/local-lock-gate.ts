import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout } from "node:timers/promises";

export function sqlText(value: string) {
	return `'${value.replaceAll("'", "''")}'`;
}

export async function waitForDatabase(probe: () => boolean, failure: string) {
	const deadline = Date.now() + 10_000;
	while (!probe()) {
		assert.ok(Date.now() < deadline, failure);
		await setTimeout(30);
	}
}

export function actorStatement(actorId: string, statement: string, role = "authenticated") {
	assert.ok(role === "authenticated" || role === "service_role");
	return `SET LOCAL ROLE ${role};
		SELECT set_config('request.jwt.claims', ${sqlText(JSON.stringify({ sub: actorId, role, aud: "authenticated" }))}, true);
		${statement};`;
}

export async function withHeldTransaction<T>(sql: string, whileHeld: () => Promise<T>) {
	const db = new URL(process.env.GUARDIAN_DB_URL ?? "");
	assert.equal(db.hostname, "127.0.0.1");
	assert.notEqual(db.port, "54322");
	assert.equal(db.pathname, "/postgres");
	const password = db.password;
	db.password = "";
	const processHandle = spawn("psql", [db.href, "-X", "-At", "-v", "ON_ERROR_STOP=1"], {
		env: { ...process.env, PGPASSWORD: password },
		stdio: ["pipe", "pipe", "inherit"],
	});
	const lines = createInterface({ input: processHandle.stdout });
	const closed = new Promise<number | null>((resolve, reject) => {
		processHandle.once("error", reject);
		processHandle.once("close", resolve);
	});
	const ready = new Promise<void>((resolve) => {
		lines.on("line", (line) => {
			if (line === "guardian_first_ready") resolve();
		});
	});
	processHandle.stdin.write(
		`BEGIN; SET LOCAL statement_timeout = '15s'; ${sql}\n\\echo guardian_first_ready\n`
	);
	try {
		await Promise.race([
			ready,
			closed.then((code) => {
				throw new Error(`first transaction failed (${code})`);
			}),
		]);
		const waiting = await whileHeld();
		processHandle.stdin.end("COMMIT;\n");
		assert.equal(await closed, 0);
		return waiting;
	} finally {
		if (!processHandle.stdin.destroyed) processHandle.stdin.end("ROLLBACK;\n");
	}
}
