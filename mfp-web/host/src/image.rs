use candle_core::{Device, Result, Tensor};

pub fn normalized(rgb: &[u8], device: &Device) -> Result<Tensor> {
    let n = rgb.len() / (224 * 224 * 3);
    let input =
        Tensor::from_slice(rgb, (n, 224, 224, 3), device)?.to_dtype(candle_core::DType::F32)?;
    let mean = Tensor::new(&[0.485f32, 0.456, 0.406], device)?;
    let std = Tensor::new(&[0.229f32, 0.224, 0.225], device)?;
    (input / 255.)?
        .broadcast_sub(&mean)?
        .broadcast_div(&std)?
        .permute((0, 3, 1, 2))?
        .contiguous()
}

use candle_nn::{BatchNorm, Linear, Module, ModuleT};
struct Layer {
    kernel: Tensor,
    norm: BatchNorm,
    stride: usize,
}
impl Layer {
    fn apply(&self, x: &Tensor) -> Result<Tensor> {
        let pad = self.kernel.dim(2)? / 2;
        let y = x.conv2d(&self.kernel, pad, self.stride, 1, 1)?;
        self.norm.forward_t(&y, false)
    }
}
struct Block {
    a: Layer,
    b: Layer,
    c: Layer,
    skip: Option<Layer>,
}
impl Block {
    fn apply(&self, x: &Tensor) -> Result<Tensor> {
        let y = self.a.apply(x)?.relu()?;
        let y = self.b.apply(&y)?.relu()?;
        let y = self.c.apply(&y)?;
        let shortcut = match &self.skip {
            Some(s) => s.apply(x)?,
            None => x.clone(),
        };
        (y + shortcut)?.relu()
    }
}
pub struct Network {
    stem: Layer,
    blocks: Vec<Block>,
    projection: Linear,
}
impl Network {
    // Storage order is specific to the digest-checked DISC mixup archive.
    pub fn load(device: &Device, read: impl Fn(usize) -> Vec<f32>) -> Result<Self> {
        let mut index = 0;
        let mut layer = |input, output, k, stride| -> Result<Layer> {
            let n = index;
            index += 6;
            let kernel = Tensor::from_vec(read(n), (output, input, k, k), device)?;
            let vec = |offset: usize| Tensor::from_vec(read(n + offset), output, device);
            let norm = BatchNorm::new(output, vec(3)?, vec(4)?, vec(1)?, vec(2)?, 1e-5)?;
            Ok(Layer {
                kernel,
                norm,
                stride,
            })
        };
        let stem = layer(3, 64, 7, 2)?;
        let mut input = 64;
        let mut blocks = Vec::new();
        for (stage, count) in [3, 4, 6, 3].into_iter().enumerate() {
            let width = 64 << stage;
            for j in 0..count {
                let stride = if stage > 0 && j == 0 { 2 } else { 1 };
                let block = Block {
                    a: layer(input, width, 1, 1)?,
                    b: layer(width, width, 3, stride)?,
                    c: layer(width, width * 4, 1, 1)?,
                    skip: if j == 0 {
                        Some(layer(input, width * 4, 1, stride)?)
                    } else {
                        None
                    },
                };
                blocks.push(block);
                input = width * 4;
            }
        }
        assert_eq!(index, 318);
        let projection = Linear::new(
            Tensor::from_vec(read(index), (512, 2048), device)?,
            Some(Tensor::from_vec(read(index + 1), 512, device)?),
        );
        Ok(Self {
            stem,
            blocks,
            projection,
        })
    }
    pub fn forward(
        &self,
        x: &Tensor,
        mut trace: impl FnMut(&'static str, &Tensor),
    ) -> Result<Tensor> {
        trace("weight", &self.stem.kernel);
        let mut y = self
            .stem
            .apply(x)?
            .relu()?
            .pad_with_zeros(2, 1, 1)?
            .pad_with_zeros(3, 1, 1)?
            .max_pool2d_with_stride(3, 2)?;
        trace("stem", &y);
        for b in &self.blocks {
            y = b.apply(&y)?;
            trace("block", &y);
        }
        let z = y.maximum(1e-6f32)?.powf(3.)?.mean((2, 3))?.powf(1. / 3.)?;
        trace("GeM", &z);
        trace("projection_weight", self.projection.weight());
        let v = self.projection.forward(&z)?;
        trace("projection", &v);
        let unit = v.broadcast_div(&v.sqr()?.sum_keepdim(1)?.sqrt()?.maximum(1e-12f32)?)?;
        trace("L2", &unit);
        Ok(unit)
    }
}
pub fn quantize(row: &[f32]) -> Vec<i8> {
    let scale = row.iter().map(|v| v.abs()).fold(0., f32::max) / 127.;
    row.iter()
        .map(|v| (v / scale).round().clamp(-127., 127.) as i8)
        .collect()
}
