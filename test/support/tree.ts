import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";

/** Every file under a directory with its content; a missing directory is empty. */
export function treeOf(root: string): Record<string, string> {
	const files: Record<string, string> = {};
	const walk = (dir: string) => {
		let names: string[];
		try {
			names = readdirSync(dir);
		} catch {
			return;
		}
		for (const name of names) {
			const path = join(dir, name);
			if (statSync(path).isDirectory()) walk(path);
			else files[path.slice(root.length)] = readFileSync(path, "utf8");
		}
	};
	walk(root);
	return files;
}
