//! Compare already authorized, cached thumbnails without running an AI model.
//! Use the same low-frequency 63-bit DCT layout as the WD visual index.
use std::io::Read;
use std::path::Path;
use std::sync::LazyLock;

const SIDE: usize = 32;
static BASIS: LazyLock<[[f64; 8]; SIDE]> = LazyLock::new(|| {
    std::array::from_fn(|n| {
        std::array::from_fn(|k| {
            let scale = if k == 0 {
                std::f64::consts::FRAC_1_SQRT_2
            } else {
                1.0
            };
            scale * (std::f64::consts::PI * (n as f64 + 0.5) * k as f64 / SIDE as f64).cos()
        })
    })
});

pub fn thumbnail(path: &Path) -> Option<String> {
    let mut buffer = Vec::new();
    std::fs::File::open(path)
        .ok()?
        .take(128 * 128 * 4 + 1024)
        .read_to_end(&mut buffer)
        .ok()?;
    fingerprint(&buffer)
}

fn fingerprint(bmp: &[u8]) -> Option<String> {
    let word = |offset: usize| {
        Some(i32::from_le_bytes(
            bmp.get(offset..offset + 4)?.try_into().ok()?,
        ))
    };
    if bmp.get(..2)? != b"BM" || word(14)? < 40 || word(30)? != 0 {
        return None;
    }
    let pixels = usize::try_from(word(10)?).ok()?;
    let width = usize::try_from(word(18)?).ok()?;
    let h = word(22)?;
    let height = h.unsigned_abs() as usize;
    let bytes = match bmp.get(28..30)? {
        [24, 0] => 3,
        [32, 0] => 4,
        _ => return None,
    };
    if pixels < 54 || !(1..=128).contains(&width) || !(1..=128).contains(&height) {
        return None;
    }
    let stride = (width * bytes).next_multiple_of(4);
    let data = bmp.get(pixels..pixels + height * stride)?;
    let mut rows = [[0.0; 8]; SIDE];
    let mut minimum = 255.0_f64;
    let mut maximum = 0.0_f64;
    for (y, row) in rows.iter_mut().enumerate() {
        let y0 = y * height / SIDE;
        let y1 = ((y + 1) * height / SIDE).max(y0 + 1);
        for (x, weights) in BASIS.iter().enumerate() {
            let x0 = x * width / SIDE;
            let x1 = ((x + 1) * width / SIDE).max(x0 + 1);
            let mut gray = 0.0;
            for dy in y0..y1 {
                let from = if h < 0 { dy } else { height - dy - 1 };
                for dx in x0..x1 {
                    let i = from * stride + dx * bytes;
                    gray += 0.114 * f64::from(data[i])
                        + 0.587 * f64::from(data[i + 1])
                        + 0.299 * f64::from(data[i + 2]);
                }
            }
            gray /= ((x1 - x0) * (y1 - y0)) as f64;
            minimum = minimum.min(gray);
            maximum = maximum.max(gray);
            for (coefficient, weight) in row.iter_mut().zip(weights) {
                *coefficient += gray * weight;
            }
        }
    }
    if maximum - minimum < 8.0 {
        return None;
    }
    let mut coefficients = [0.0; 63];
    for (i, coefficient) in coefficients.iter_mut().enumerate() {
        let (u, v) = ((i + 1) % 8, (i + 1) / 8);
        *coefficient = rows
            .iter()
            .enumerate()
            .map(|(y, row)| row[u] * BASIS[y][v])
            .sum();
    }
    let mut ordered = coefficients;
    ordered.sort_unstable_by(f64::total_cmp);
    let mut hash = 0_u64;
    for (index, value) in coefficients.into_iter().enumerate() {
        if value > ordered[31] {
            hash |= 1_u64 << (63 - index);
        }
    }
    Some(format!("{hash:016x}"))
}
