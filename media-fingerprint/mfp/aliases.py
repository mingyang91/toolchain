"""Ordered archive provenance, isolated from object identity and visual matching."""

import json
import re


SCHEMA = """
CREATE TABLE IF NOT EXISTS source_aliases (
    alias_id INTEGER PRIMARY KEY, media_id TEXT NOT NULL, revision INTEGER NOT NULL,
    size_bytes INTEGER, prefix_sha256 TEXT, sha256 TEXT, md5 TEXT, sha1 TEXT,
    coverage TEXT NOT NULL, mappings TEXT NOT NULL,
    FOREIGN KEY(media_id,revision) REFERENCES relation_assets(media_id,revision) ON DELETE CASCADE
);
CREATE INDEX IF NOT EXISTS source_alias_media ON source_aliases(media_id);
CREATE INDEX IF NOT EXISTS source_alias_size ON source_aliases(size_bytes);
CREATE INDEX IF NOT EXISTS source_alias_prefix ON source_aliases(prefix_sha256,size_bytes);
CREATE INDEX IF NOT EXISTS source_alias_sha256 ON source_aliases(sha256,size_bytes);
CREATE INDEX IF NOT EXISTS source_alias_md5 ON source_aliases(md5,size_bytes);
CREATE INDEX IF NOT EXISTS source_alias_sha1 ON source_aliases(sha1,size_bytes);
CREATE TABLE IF NOT EXISTS source_alias_keys (
    alias_id INTEGER NOT NULL REFERENCES source_aliases(alias_id) ON DELETE CASCADE,
    provider TEXT NOT NULL, namespace TEXT NOT NULL, scope TEXT NOT NULL, id_sha256 TEXT NOT NULL,
    PRIMARY KEY(provider,namespace,scope,id_sha256,alias_id)
) WITHOUT ROWID;
CREATE INDEX IF NOT EXISTS source_alias_key_owner ON source_alias_keys(alias_id);
"""

KEY_FIELDS = ("provider", "namespace", "scope", "id_sha256")
DIGEST_FIELDS = {"prefix_sha256": 64, "sha256": 64, "md5": 32, "sha1": 40}


def key_tuple(key):
    if not isinstance(key, dict) or set(key) != set(KEY_FIELDS):
        raise ValueError("source key requires provider, namespace, scope and id_sha256")
    for name in KEY_FIELDS[:-1]:
        value = key[name]
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9_.-]{1,64}", value):
            raise ValueError("invalid source key namespace")
    digest = key["id_sha256"]
    if not isinstance(digest, str) or not re.fullmatch(r"[0-9a-f]{64}", digest):
        raise ValueError("source key requires lowercase sha256")
    return tuple(key[name] for name in KEY_FIELDS)


def _span(value):
    return (isinstance(value, list) and len(value) == 2 and all(type(x) is int for x in value)
            and 0 <= value[0] < value[1] < 2**53)


def normalize(values):
    if not isinstance(values, list) or len(values) > 256:
        raise ValueError("invalid source_aliases list")
    normalized = {}
    for item in values:
        if not isinstance(item, dict) or item.keys() - {*DIGEST_FIELDS, "size_bytes", "coverage", "mappings", "source_keys"}:
            raise ValueError("invalid source alias fields")
        size, coverage = item.get("size_bytes"), item.get("coverage")
        if "size_bytes" in item and (type(size) is not int or not 0 <= size < 2**63):
            raise ValueError("invalid source alias size")
        if coverage not in ("full", "partial", "unknown"):
            raise ValueError("source alias requires coverage")
        for field, length in DIGEST_FIELDS.items():
            if field in item and (not isinstance(item[field], str) or not re.fullmatch(rf"[a-f0-9]{{{length}}}", item[field])):
                raise ValueError("invalid source alias digest")
        if (size is not None and size <= 262144 and "sha256" in item and "prefix_sha256" in item
                and item["prefix_sha256"] != item["sha256"]):
            raise ValueError("short source alias prefix disagrees with whole sha256")
        keys = item.get("source_keys", [])
        if not isinstance(keys, list) or len(keys) > 64:
            raise ValueError("invalid source alias keys")
        keys = sorted(set(map(key_tuple, keys)))
        if not keys and not item.keys() & {"sha256", "md5", "sha1"}:
            raise ValueError("source alias requires a whole digest or a source key")
        mappings = item.get("mappings", [])
        if not isinstance(mappings, list) or len(mappings) > 256 or (coverage == "partial" and not mappings):
            raise ValueError("partial source alias requires a mapping")
        for mapping in mappings:
            if (not isinstance(mapping, dict) or set(mapping) != {"source_ms", "archive_ms"}
                    or not _span(mapping["source_ms"]) or not _span(mapping["archive_ms"])):
                raise ValueError("invalid source alias mapping")
        spans = sorted({(*m["source_ms"], *m["archive_ms"]) for m in mappings})
        identity = json.dumps([size, *(item.get(k) for k in DIGEST_FIELDS), keys], separators=(",", ":"))
        row = {"size_bytes": size, **{k: item.get(k) for k in DIGEST_FIELDS}, "coverage": coverage,
               "mappings": [{"source_ms": [a, b], "archive_ms": [c, d]} for a, b, c, d in spans],
               "source_keys": [dict(zip(KEY_FIELDS, key)) for key in keys]}
        if identity in normalized and normalized[identity] != row:
            raise ValueError("conflicting source alias mappings")
        normalized[identity] = row
    return json.dumps([normalized[key] for key in sorted(normalized)], separators=(",", ":"), sort_keys=True)


def register(db, media_id, revision, values, duration):
    db.execute("DELETE FROM source_aliases WHERE media_id=?", (media_id,))
    for item in json.loads(values):
        if any(mapping["archive_ms"][1] > duration for mapping in item["mappings"]):
            raise ValueError("source alias mapping exceeds archive duration")
        alias_id = db.execute("""INSERT INTO source_aliases(media_id,revision,size_bytes,prefix_sha256,sha256,md5,sha1,coverage,mappings)
            VALUES (?,?,?,?,?,?,?,?,?)""", (media_id, revision, item["size_bytes"], item["prefix_sha256"],
            item["sha256"], item["md5"], item["sha1"], item["coverage"], json.dumps(item["mappings"], separators=(",", ":")))).lastrowid
        db.executemany("INSERT INTO source_alias_keys VALUES (?,?,?,?,?)",
                       ((alias_id, *key_tuple(key)) for key in item["source_keys"]))


def fits_duration(values, duration):
    return all(m["archive_ms"][1] <= duration for item in json.loads(values) for m in item["mappings"])


def query_parts(size, algorithm, digest, key):
    primary = """SELECT a.media_id,r.revision,e.revision AS source_revision,a.kind,a.duration,
                 'archive_object' AS match_role,0 AS alias_id,NULL AS coverage,NULL AS mappings
                 FROM assets a JOIN relation_assets r USING(media_id) LEFT JOIN source_events e USING(media_id)"""
    lineage = """SELECT a.media_id,r.revision,e.revision AS source_revision,a.kind,a.duration,
                 'source_alias' AS match_role,s.alias_id,s.coverage,s.mappings
                 FROM source_aliases s JOIN relation_assets r USING(media_id,revision)
                 JOIN assets a USING(media_id) JOIN source_events e USING(media_id)"""
    if key is not None:
        sql = lineage + """ JOIN source_alias_keys k USING(alias_id) WHERE a.status='ready'
                             AND k.provider=? AND k.namespace=? AND k.scope=? AND k.id_sha256=?"""
        return sql, key
    object_where, alias_where, params = ["a.status='ready'"], ["a.status='ready'"], []
    if size is not None:
        object_where.append("a.input_bytes=?")
        alias_where.append("s.size_bytes=?")
        params.append(size)
    if algorithm:
        if algorithm == "sha256":
            object_where.append("a.digest=?")
        else:
            columns = {"prefix_sha256": "head_sha256", "md5": "md5", "sha1": "sha1"}
            primary += " JOIN asset_bytes f USING(media_id)"
            object_where.append(f"f.{columns[algorithm]}=?")
        alias_where.append(f"s.{algorithm}=?")
        params.append(digest)
    sql = f"{primary} WHERE {' AND '.join(object_where)} UNION ALL {lineage} WHERE {' AND '.join(alias_where)}"
    return sql, (*params, *params)
