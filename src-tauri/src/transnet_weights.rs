//! Repack the single pinned TransNetV2 checkpoint shard without loading a graph.

use serde::{Serialize, Serializer, ser::SerializeMap};
use sha2::{Digest, Sha256};
use std::{
    fs::File,
    io::{BufWriter, Read, Write},
    path::Path,
};

pub(crate) const URL: &str = "https://media.githubusercontent.com/media/soCzech/TransNetV2/85cef72af9a916bdfd7cc94a670c9cdfbf12d1ed/inference/transnetv2-weights/variables/variables.data-00000-of-00001";
pub(crate) const BYTES: u64 = 30_516_656;
pub(crate) const SHA256: &str = "b8c9dc3eb807583e6215cabee9ca61737b3eb1bceff68418b43bf71459669367";

#[derive(Serialize)]
struct HeaderEntry<'a> {
    dtype: &'static str,
    shape: &'a [usize],
    data_offsets: [usize; 2],
}

pub(crate) fn convert(
    source: &Path,
    destination: &Path,
    check: &impl Fn() -> Result<(), String>,
) -> Result<(), String> {
    check()?;
    let mut shard = Vec::with_capacity(BYTES as usize + 1);
    File::open(source)
        .and_then(|file| file.take(BYTES + 1).read_to_end(&mut shard))
        .map_err(|error| error.to_string())?;
    // Validate the actual snapshot used for conversion, including on cache hits.
    if shard.len() as u64 != BYTES || format!("{:x}", Sha256::digest(&shard)) != SHA256 {
        return Err("packCorrupt".into());
    }

    // This manifest contains tensor names, shapes and byte offsets for exactly
    // the shard above, ordered like the existing Safetensors artifact.
    let layout: Vec<(String, Vec<usize>, Option<usize>)> =
        serde_json::from_str(include_str!("transnet_layout.json"))
            .map_err(|error| error.to_string())?;
    let mut header = Vec::new();
    let mut serializer = serde_json::Serializer::new(&mut header);
    let mut entries = serializer
        .serialize_map(Some(layout.len()))
        .map_err(|error| error.to_string())?;
    let mut end = 0;
    for (name, shape, offset) in &layout {
        let dtype = if offset.is_some() { "F32" } else { "I64" };
        let start = end;
        end += tensor_bytes(shape, *offset);
        entries
            .serialize_entry(
                name,
                &HeaderEntry {
                    dtype,
                    shape,
                    data_offsets: [start, end],
                },
            )
            .map_err(|error| error.to_string())?;
    }
    entries.end().map_err(|error| error.to_string())?;
    header.resize(header.len().next_multiple_of(8), b' ');

    let mut output =
        BufWriter::new(File::create_new(destination).map_err(|error| error.to_string())?);
    output
        .write_all(&(header.len() as u64).to_le_bytes())
        .and_then(|()| output.write_all(&header))
        .map_err(|error| error.to_string())?;
    for (_, shape, offset) in layout {
        check()?;
        write_tensor(&mut output, &shard, &shape, offset).map_err(|error| error.to_string())?;
    }
    output.flush().map_err(|error| error.to_string())
}

fn tensor_bytes(shape: &[usize], offset: Option<usize>) -> usize {
    if offset.is_some() {
        shape.iter().product::<usize>() * 4
    } else {
        8
    }
}

fn write_tensor(
    output: &mut impl Write,
    shard: &[u8],
    shape: &[usize],
    offset: Option<usize>,
) -> std::io::Result<()> {
    let Some(offset) = offset else {
        // The official converter initializes the PyTorch batch counters to one.
        return output.write_all(&1_i64.to_le_bytes());
    };
    let data = &shard[offset..offset + tensor_bytes(shape, Some(offset))];
    let [outputs, inputs, spatial @ ..] = shape else {
        return output.write_all(data);
    };
    // Dense kernels change from IO to OI, and convolution kernels from THWIO
    // to OITHW. Copy each float as bytes to preserve its exact representation.
    for out in 0..*outputs {
        for input in 0..*inputs {
            for position in 0..spatial.iter().product::<usize>() {
                let index = ((position * inputs + input) * outputs + out) * 4;
                output.write_all(&data[index..index + 4])?;
            }
        }
    }
    Ok(())
}
