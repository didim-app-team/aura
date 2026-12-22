//! The archive file: `memory_items` rows ⇄ Parquet, without loss (deploy/docs/memory-archive.md).
//! A row is a list of JSON values in `COLUMNS` order. Plain types only, so any Parquet reader works.

use bytes::Bytes;
use parquet::basic::Compression;
use parquet::column::reader::ColumnReader;
use parquet::column::writer::ColumnWriter;
use parquet::data_type::ByteArray;
use parquet::errors::ParquetError;
use parquet::file::properties::WriterProperties;
use parquet::file::reader::{FileReader, SerializedFileReader};
use parquet::file::writer::SerializedFileWriter;
use parquet::schema::parser::parse_message_type;
use serde_json::{json, Value};
use std::sync::Arc;

pub type Row = Vec<Value>;

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Kind {
    Text,
    Json,
    Real,
    /// Microseconds since 1970 UTC — exactly what PG stores.
    Time,
}

pub struct Column {
    pub name: &'static str,
    pub kind: Kind,
    pub required: bool,
}

const fn col(name: &'static str, kind: Kind, required: bool) -> Column {
    Column { name, kind, required }
}

/// Every stored column of `memory_items`; `content_tsv` is generated from `content`.
/// The job refuses to archive a table that has any other column.
pub const COLUMNS: &[Column] = &[
    col("id", Kind::Text, true),
    col("tenant_id", Kind::Text, true),
    col("principal_id", Kind::Text, false),
    col("agent_id", Kind::Text, false),
    col("session_id", Kind::Text, false),
    col("run_id", Kind::Text, false),
    col("memory_type", Kind::Text, true),
    col("content", Kind::Text, true),
    col("metadata", Kind::Json, true),
    col("confidence", Kind::Real, false),
    col("source_event_id", Kind::Text, false),
    col("supersedes_id", Kind::Text, false),
    col("valid_from", Kind::Time, true),
    col("valid_until", Kind::Time, false),
    col("created_at", Kind::Time, true),
    col("updated_at", Kind::Time, true),
];

/// A text field of a row; `None` when NULL.
pub fn text<'a>(row: &'a Row, name: &str) -> Option<&'a str> {
    let at = COLUMNS.iter().position(|c| c.name == name)?;
    row.get(at)?.as_str()
}

fn schema() -> String {
    let fields: String = COLUMNS
        .iter()
        .map(|c| {
            let rep = if c.required { "REQUIRED" } else { "OPTIONAL" };
            let (ty, logical) = match c.kind {
                Kind::Text => ("BINARY", " (UTF8)"),
                Kind::Json => ("BINARY", " (JSON)"),
                Kind::Real => ("FLOAT", ""),
                Kind::Time => ("INT64", " (TIMESTAMP(MICROS,true))"),
            };
            format!("{rep} {ty} {}{logical}; ", c.name)
        })
        .collect();
    format!("message memory_items {{ {fields}}}")
}

fn bad(what: &str) -> ParquetError {
    ParquetError::General(what.to_string())
}

/// Definition levels, and the values that are there. A value of the wrong type is an error.
fn present<T>(rows: &[Row], at: usize, get: impl Fn(&Value) -> Option<T>) -> Result<(Vec<i16>, Vec<T>), ParquetError> {
    let (mut defs, mut values) = (Vec::with_capacity(rows.len()), Vec::new());
    for row in rows {
        match row.get(at) {
            Some(Value::Null) if !COLUMNS[at].required => defs.push(0),
            Some(v) => {
                values.push(get(v).ok_or_else(|| bad(&format!("value_invalid:{}", COLUMNS[at].name)))?);
                defs.push(1);
            }
            None => return Err(bad("row_too_short")),
        }
    }
    Ok((defs, values))
}

pub fn encode(rows: &[Row]) -> Result<Vec<u8>, ParquetError> {
    let props = WriterProperties::builder().set_compression(Compression::SNAPPY).build();
    let mut w = SerializedFileWriter::new(Vec::new(), Arc::new(parse_message_type(&schema())?), Arc::new(props))?;
    let mut group = w.next_row_group()?;
    for (at, c) in COLUMNS.iter().enumerate() {
        let mut out = group.next_column()?.ok_or_else(|| bad("column_missing"))?;
        let levels = |defs: &Vec<i16>| (!c.required).then(|| defs.clone());
        match out.untyped() {
            ColumnWriter::ByteArrayColumnWriter(w) => {
                let (defs, v) = present(rows, at, |v| v.as_str().map(ByteArray::from))?;
                w.write_batch(&v, levels(&defs).as_deref(), None)?;
            }
            ColumnWriter::FloatColumnWriter(w) => {
                let (defs, v) = present(rows, at, |v| v.as_f64().map(|f| f as f32))?;
                w.write_batch(&v, levels(&defs).as_deref(), None)?;
            }
            ColumnWriter::Int64ColumnWriter(w) => {
                let (defs, v) = present(rows, at, Value::as_i64)?;
                w.write_batch(&v, levels(&defs).as_deref(), None)?;
            }
            _ => return Err(bad("column_type_unexpected")),
        }
        out.close()?;
    }
    group.close()?;
    w.into_inner()
}

pub fn decode(file: Vec<u8>) -> Result<Vec<Row>, ParquetError> {
    let r = SerializedFileReader::new(Bytes::from(file))?;
    let names: Vec<&str> = r.metadata().file_metadata().schema_descr().columns().iter().map(|c| c.name()).collect();
    if names != COLUMNS.iter().map(|c| c.name).collect::<Vec<_>>() {
        return Err(bad("columns_unexpected"));
    }
    let mut rows: Vec<Row> = Vec::new();
    for g in 0..r.num_row_groups() {
        let group = r.get_row_group(g)?;
        let n = usize::try_from(group.metadata().num_rows()).map_err(|_| bad("row_count_invalid"))?;
        let start = rows.len();
        rows.resize_with(start + n, || Vec::with_capacity(COLUMNS.len()));
        for (at, c) in COLUMNS.iter().enumerate() {
            // The reader may hand out fewer records than asked for (page ends).
            macro_rules! read {
                ($r:expr, $json:expr) => {{
                    let (mut defs, mut values, mut got) = (Vec::new(), Vec::new(), 0);
                    while got < n {
                        let (records, _, _) =
                            $r.read_records(n - got, (!c.required).then_some(&mut defs), None, &mut values)?;
                        if records == 0 {
                            return Err(bad("column_too_short"));
                        }
                        got += records;
                    }
                    let mut values = values.into_iter();
                    for (i, row) in rows[start..].iter_mut().enumerate() {
                        row.push(if c.required || defs[i] == 1 {
                            $json(values.next().ok_or_else(|| bad("column_too_short"))?)?
                        } else {
                            Value::Null
                        });
                    }
                }};
            }
            match group.get_column_reader(at)? {
                ColumnReader::ByteArrayColumnReader(mut r) => {
                    read!(r, |v: ByteArray| v.as_utf8().map(|s| json!(s)))
                }
                ColumnReader::FloatColumnReader(mut r) => {
                    read!(r, |v: f32| Ok::<_, ParquetError>(json!(f64::from(v))))
                }
                ColumnReader::Int64ColumnReader(mut r) => read!(r, |v: i64| Ok::<_, ParquetError>(json!(v))),
                _ => return Err(bad("column_type_unexpected")),
            }
        }
    }
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(i: usize) -> Row {
        COLUMNS
            .iter()
            .map(|c| match c.kind {
                _ if !c.required && i.is_multiple_of(3) => Value::Null,
                Kind::Text => json!(format!("{}-{i} 가\n\u{1f600}", c.name)),
                Kind::Json => json!(format!(r#"{{"n": {i}, "s": "ㄱ"}}"#)),
                Kind::Real => json!(f64::from(0.1f32 * i as f32)),
                Kind::Time => json!(1_600_000_000_123_456i64 + i as i64),
            })
            .collect()
    }

    #[test]
    fn rows_survive_unchanged() {
        for n in [1, 3, 5000] {
            let rows: Vec<Row> = (0..n).map(row).collect();
            assert_eq!(decode(encode(&rows).unwrap()).unwrap(), rows, "{n} rows");
        }
    }

    #[test]
    fn a_value_that_does_not_fit_is_an_error() {
        for (name, v) in [("content", Value::Null), ("content", json!(1)), ("created_at", json!("2020")), ("valid_until", json!(1.5))] {
            let mut r = row(1);
            r[COLUMNS.iter().position(|c| c.name == name).unwrap()] = v;
            assert!(encode(&[r]).unwrap_err().to_string().contains(name));
        }
        assert!(encode(&[vec![]]).is_err());
    }

    #[test]
    fn a_damaged_file_is_an_error() {
        let mut f = encode(&[row(1), row(2)]).unwrap();
        assert!(decode(f[..f.len() - 9].to_vec()).is_err());
        f.truncate(3);
        assert!(decode(f).is_err());
    }
}
