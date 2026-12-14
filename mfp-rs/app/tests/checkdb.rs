// Read and alter only a discarded copy of a synthetic state, while offline.
use redb::{Database, ReadableDatabase, ReadableTable, TableDefinition};
type R = Result<(), Box<dyn std::error::Error>>;
fn main() -> R {
    let mut args = std::env::args().skip(1);
    let command = args.next().unwrap();
    let root = std::path::PathBuf::from(args.next().unwrap());
    assert!(root.join("synthetic-copy").is_file());
    let db = Database::open(root.join("index.redb"))?;
    let rows: TableDefinition<&str, &[u8]> = TableDefinition::new("rows");
    let data: TableDefinition<&str, &[u8]> = TableDefinition::new("data");
    if command == "read" {
        let r = db.begin_read()?;
        let t = r.open_table(data)?;
        let mut val: serde_json::Value =
            serde_json::from_slice(t.get("catalog")?.unwrap().value())?;
        let keys = r
            .open_table(rows)?
            .iter()?
            .map(|e| e.unwrap().0.value().to_string())
            .collect::<Vec<_>>();
        let blobs = t
            .iter()?
            .map(|e| e.unwrap().0.value().to_string())
            .collect::<Vec<_>>();
        val["keys"] = serde_json::json!(keys);
        val["blobs"] = serde_json::json!(blobs);
        println!("{val}");
        return Ok(());
    }
    let w = db.begin_write()?;
    if command == "drop" {
        assert!(w.delete_table(rows)?);
    } else {
        let mut t = w.open_table(if command == "row" { rows } else { data })?;
        let k = args.next().unwrap();
        let val = t.remove(k.as_str())?.unwrap().value().to_vec();
        if command == "swap" {
            let other = args.next().unwrap();
            let alt = t.remove(other.as_str())?.unwrap().value().to_vec();
            assert_ne!(val, alt);
            t.insert(k.as_str(), alt.as_slice())?;
            t.insert(other.as_str(), val.as_slice())?;
        }
    }
    w.commit()?;
    Ok(())
}
