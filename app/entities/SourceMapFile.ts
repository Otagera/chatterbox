import { Entity, Property, Unique } from "@mikro-orm/mongodb";
import { BaseEntity } from "./BaseEntity";

/**
 * An uploaded source map for one bundle file of one release. Kept private:
 * maps reveal your original source, so they're never served back.
 *
 * Read and written through the raw collection (app/sourcemaps/store.ts),
 * because `data` is a gzipped Buffer; this class exists for the indexes.
 */
@Entity({ tableName: "sourceMap" })
@Unique({ properties: ["appName", "release", "file"] })
export class SourceMapFile extends BaseEntity {
	@Property()
	appName: string;

	@Property()
	release: string;

	/** Bundle path as served, e.g. "assets/index-3f9a1c2b.js". */
	@Property()
	file: string;

	/** Size of the uncompressed map, in bytes. */
	@Property()
	size: number;

	/** The map JSON, gzipped. */
	@Property({ lazy: true, nullable: true })
	data?: unknown;

	constructor(appName: string, release: string, file: string, size: number) {
		super();
		this.appName = appName;
		this.release = release;
		this.file = file;
		this.size = size;
	}
}
