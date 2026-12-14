//! Metal GPU instanced terminal renderer targeting `CAMetalLayer`.
//!
//! Renders a complete `RenderSnapshot` in a single Metal render pass:
//! 1. Background / selection / search / decoration / geometric block-element &
//!    box-drawing / cursor / scrollbar quads (instanced).
//! 2. CoreText grayscale text & Apple Color Emoji atlas quads (instanced), and
//!    the curves and slants that the engine draws itself.

// This code runs under AppKit callbacks and inside frames, where a panic is a
// crash in someone's terminal. The lints keep panicking shortcuts out of it;
// test modules opt out.
#![deny(
    clippy::expect_used,
    clippy::unwrap_used,
    clippy::panic,
    clippy::unreachable
)]

use std::ptr::NonNull;

use objc2::rc::Retained;
use objc2::runtime::ProtocolObject;
use objc2_foundation::NSString;
use objc2_metal::{
    MTLBlendFactor, MTLBlendOperation, MTLBuffer, MTLClearColor, MTLCommandBuffer,
    MTLCommandBufferStatus, MTLCommandEncoder, MTLCommandQueue, MTLCreateSystemDefaultDevice,
    MTLDevice, MTLLibrary, MTLLoadAction, MTLPixelFormat, MTLPrimitiveType,
    MTLRenderCommandEncoder, MTLRenderPassDescriptor, MTLRenderPipelineDescriptor,
    MTLRenderPipelineState, MTLResourceOptions, MTLStoreAction, MTLTexture, MTLViewport,
};
use objc2_quartz_core::{CAMetalDrawable, CAMetalLayer};

use crate::atlas::{CachedGlyph, CellMetrics, GlyphAtlas, GlyphKey};
use crate::fonts::FontRequest;
use crate::geometry::{PAD_X_PT, PAD_Y_PT, grid_for_frame, scrollbar_thumb};
use crate::signs::{Sign, curl_height};
use crate::theme::Rgba;
use crate::vt::{CursorStylePref, RenderCell, RenderSnapshot, Underline};

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct ViewportUniform {
    width: f32,
    height: f32,
    _pad: [f32; 2],
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct QuadInstance {
    pos: [f32; 2],
    size: [f32; 2],
    color: [f32; 4],
}

#[repr(C)]
#[derive(Debug, Clone, Copy)]
struct GlyphInstance {
    pos: [f32; 2],
    size: [f32; 2],
    uv: [f32; 4],
    color: [f32; 4],
    is_color: u32,
    _pad: [u32; 3],
}

// CPU/GPU instance strides must match the MSL structs below exactly.
const _: () = assert!(std::mem::size_of::<QuadInstance>() == 32);
const _: () = assert!(std::mem::size_of::<GlyphInstance>() == 64);
const _: () = assert!(std::mem::size_of::<ViewportUniform>() == 16);

const SHADER_SOURCE: &str = r#"
#include <metal_stdlib>
using namespace metal;

struct Viewport {
    float width;
    float height;
    float2 _pad;
};

struct QuadInstance {
    float2 pos;
    float2 size;
    float4 color;
};

// NOTE: scalar padding only — `uint3` is 16-byte aligned in MSL and would
// make the GPU stride 80 bytes instead of the 64 bytes Rust writes.
struct GlyphInstance {
    float2 pos;
    float2 size;
    float4 uv;
    float4 color;
    uint is_color;
    uint _pad0;
    uint _pad1;
    uint _pad2;
};

struct QuadOut {
    float4 position [[position]];
    float4 color;
};

struct GlyphOut {
    float4 position [[position]];
    float2 uv;
    float4 color;
    uint is_color;
};

constant float2 UNIT_QUAD[6] = {
    float2(0.0, 0.0),
    float2(1.0, 0.0),
    float2(0.0, 1.0),
    float2(1.0, 0.0),
    float2(1.0, 1.0),
    float2(0.0, 1.0),
};

vertex QuadOut quad_vertex(
    uint vid [[vertex_id]],
    uint iid [[instance_id]],
    constant Viewport &vp [[buffer(0)]],
    const device QuadInstance *instances [[buffer(1)]]
) {
    QuadInstance inst = instances[iid];
    float2 px = inst.pos + UNIT_QUAD[vid] * inst.size;
    float2 ndc = float2(
        (px.x / vp.width) * 2.0 - 1.0,
        1.0 - (px.y / vp.height) * 2.0
    );
    QuadOut out;
    out.position = float4(ndc, 0.0, 1.0);
    out.color = inst.color;
    return out;
}

fragment float4 quad_fragment(QuadOut in [[stage_in]]) {
    return in.color;
}

vertex GlyphOut glyph_vertex(
    uint vid [[vertex_id]],
    uint iid [[instance_id]],
    constant Viewport &vp [[buffer(0)]],
    const device GlyphInstance *instances [[buffer(1)]]
) {
    GlyphInstance inst = instances[iid];
    float2 unit = UNIT_QUAD[vid];
    float2 px = inst.pos + unit * inst.size;
    float2 ndc = float2(
        (px.x / vp.width) * 2.0 - 1.0,
        1.0 - (px.y / vp.height) * 2.0
    );
    GlyphOut out;
    out.position = float4(ndc, 0.0, 1.0);
    out.uv = float2(
        mix(inst.uv.x, inst.uv.z, unit.x),
        mix(inst.uv.y, inst.uv.w, unit.y)
    );
    out.color = inst.color;
    out.is_color = inst.is_color;
    return out;
}

fragment float4 glyph_fragment(
    GlyphOut in [[stage_in]],
    texture2d<float> mono_tex [[texture(0)]],
    texture2d<float> color_tex [[texture(1)]]
) {
    constexpr sampler s(mag_filter::nearest, min_filter::nearest, address::clamp_to_edge);
    if (in.is_color != 0u) {
        // color_tex holds premultiplied BGRA from CoreGraphics.
        return color_tex.sample(s, in.uv);
    }
    float cov = mono_tex.sample(s, in.uv).r;
    // Slight gamma lift for crisp dark-background Retina text contrast;
    // output premultiplied RGB so both mono & color emoji share one blend mode.
    cov = pow(saturate(cov), 0.92);
    float alpha = in.color.a * cov;
    return float4(in.color.rgb * alpha, alpha);
}
"#;

pub struct MetalRenderer {
    device: Retained<ProtocolObject<dyn MTLDevice>>,
    queue: Retained<ProtocolObject<dyn MTLCommandQueue>>,
    quad_pipeline: Retained<ProtocolObject<dyn MTLRenderPipelineState>>,
    glyph_pipeline: Retained<ProtocolObject<dyn MTLRenderPipelineState>>,
    pub atlas: GlyphAtlas,
    quad_buf: Option<Retained<ProtocolObject<dyn MTLBuffer>>>,
    quad_cap: usize,
    glyph_buf: Option<Retained<ProtocolObject<dyn MTLBuffer>>>,
    glyph_cap: usize,
    /// The frame that reads the two buffers.
    last_frame: Option<Retained<ProtocolObject<dyn MTLCommandBuffer>>>,
    // Reusable CPU staging vectors to avoid per-frame allocations.
    bg_quads: Vec<QuadInstance>,
    fg_quads: Vec<QuadInstance>,
    glyphs: Vec<GlyphInstance>,
}

impl MetalRenderer {
    pub fn new(font: &FontRequest, scale: f32) -> Result<Self, String> {
        let device = MTLCreateSystemDefaultDevice()
            .ok_or_else(|| "no Metal GPU device available".to_string())?;
        let queue = device
            .newCommandQueue()
            .ok_or_else(|| "failed to create Metal command queue".to_string())?;

        let src = NSString::from_str(SHADER_SOURCE);
        let library = device
            .newLibraryWithSource_options_error(&src, None)
            .map_err(|e| format!("Metal shader compilation failed: {e}"))?;

        let quad_pipeline =
            build_pipeline(&device, &library, "quad_vertex", "quad_fragment", false)?;
        let glyph_pipeline =
            build_pipeline(&device, &library, "glyph_vertex", "glyph_fragment", true)?;

        let atlas = GlyphAtlas::new(device.clone(), font, scale)?;

        Ok(Self {
            device,
            queue,
            quad_pipeline,
            glyph_pipeline,
            atlas,
            quad_buf: None,
            quad_cap: 0,
            glyph_buf: None,
            glyph_cap: 0,
            last_frame: None,
            bg_quads: Vec::with_capacity(1024),
            fg_quads: Vec::with_capacity(512),
            glyphs: Vec::with_capacity(4096),
        })
    }

    pub fn device(&self) -> &ProtocolObject<dyn MTLDevice> {
        &self.device
    }

    pub fn metrics(&self) -> CellMetrics {
        self.atlas.metrics
    }

    pub fn update_font(&mut self, font: &FontRequest, scale: f32) -> bool {
        self.atlas.update_font(font, scale)
    }

    /// The `(cols, rows)` of whole cells that fit a pane of this size in
    /// points, or `None` when the size cannot hold a grid at all.
    pub fn grid_size_for_points(&self, width_pt: f64, height_pt: f64) -> Option<(usize, usize)> {
        let m = self.atlas.metrics;
        grid_for_frame(width_pt, height_pt, m.width_pt, m.height_pt)
    }

    /// Map a logical point (origin at top-left of view) to `(col, row, right_half)`.
    pub fn point_to_cell(
        &self,
        x_pt: f64,
        y_pt: f64,
        cols: usize,
        rows: usize,
    ) -> (usize, usize, bool) {
        let m = self.atlas.metrics;
        let rel_x = (x_pt as f32 - PAD_X_PT).max(0.0);
        let rel_y = (y_pt as f32 - PAD_Y_PT).max(0.0);
        let col_f = rel_x / m.width_pt;
        let row_f = rel_y / m.height_pt;
        let col = (col_f.floor() as usize).min(cols.saturating_sub(1));
        let row = (row_f.floor() as usize).min(rows.saturating_sub(1));
        let right_half = col_f.fract() >= 0.5;
        (col, row, right_half)
    }

    /// Render a `RenderSnapshot` into `layer`'s next Metal drawable.
    pub fn render(
        &mut self,
        layer: &CAMetalLayer,
        snapshot: &RenderSnapshot,
        drawable_w: u32,
        drawable_h: u32,
    ) {
        if drawable_w == 0 || drawable_h == 0 {
            return;
        }
        let Some(drawable) = layer.nextDrawable() else {
            return;
        };
        let target = drawable.texture();
        let Some(cmd_buf) = self.encode(&target, snapshot, drawable_w, drawable_h) else {
            return;
        };
        let drawable_proto: &ProtocolObject<dyn objc2_metal::MTLDrawable> =
            ProtocolObject::from_ref(&*drawable);
        cmd_buf.presentDrawable(drawable_proto);
        cmd_buf.commit();
    }

    /// Fill the lists with what the cells of `snapshot` look like.
    fn list_cells(&mut self, snapshot: &RenderSnapshot, pad_x: f32, pad_y: f32) {
        let m = self.atlas.metrics;
        self.bg_quads.clear();
        self.fg_quads.clear();
        self.glyphs.clear();

        let default_bg = snapshot.background;
        let cursor = snapshot.cursor;

        // Cells before the first of these have been looked at for a picture that
        // takes several of them, and those before the second are part of one.
        let (mut looked, mut covered) = (0, 0);

        for (at, cell) in snapshot.cells.iter().enumerate() {
            if cell.wide_spacer {
                continue;
            }
            let x = pad_x + cell.col as f32 * m.width_px;
            let y = pad_y + cell.row as f32 * m.height_px;
            let span_w = if cell.wide {
                m.width_px * 2.0
            } else {
                m.width_px
            };

            // 1. Cell background (only emit when non-default, selected, or search-matched).
            let bg_color = if cell.search_active {
                Some(snapshot.search_active_bg)
            } else if cell.selected {
                Some(snapshot.selection_bg)
            } else if cell.search_match {
                Some(snapshot.search_match_bg)
            } else if cell.bg != default_bg {
                Some(cell.bg)
            } else {
                None
            };
            if let Some(bg) = bg_color {
                self.bg_quads.push(QuadInstance {
                    pos: [x, y],
                    size: [span_w, m.height_px],
                    color: bg.to_array(),
                });
            }

            // 2. Underlines & strikethrough.
            let mut fg = cell.fg;
            let under_block_cursor = cursor.visible
                && snapshot.focused
                && cursor.shape == CursorStylePref::Block
                && cursor.col == cell.col
                && cursor.row == cell.row;
            if under_block_cursor {
                fg = snapshot.cursor_text;
            }

            if cell.underline != Underline::None {
                let color = match cell.underline_color {
                    Some([r, g, b]) => Rgba::from_rgb(r, g, b),
                    None => fg,
                };
                self.underline(cell.underline, (x, y), (cell.col, span_w), color);
            }
            if cell.strikeout {
                self.fg_quads.push(QuadInstance {
                    pos: [x, y + m.strikeout_y_px],
                    size: [span_w, m.underline_thickness_px],
                    color: fg.to_array(),
                });
            }

            // 3. Glyph or exact geometric block/box-drawing character.
            if cell.ch == ' ' && cell.zerowidth.is_none() {
                continue;
            }

            if at < covered {
                continue;
            }
            if at >= looked && cell.ch >= FIRST_JOINED {
                let picture = joined(&snapshot.cells, at, &mut self.atlas);
                looked = picture.end;
                if let Some(glyph) = picture.glyph {
                    covered = picture.end;
                    self.glyphs.push(instance(&glyph, x, y, fg));
                    continue;
                }
            }

            let key = match self.atlas.signs.get(cell.ch) {
                Some(Sign::Rects(rects)) => {
                    self.fg_quads.extend(rects.iter().map(|rect| QuadInstance {
                        pos: [x + rect.x, y + rect.y],
                        size: [rect.width, rect.height],
                        color: [fg.r, fg.g, fg.b, fg.a * rect.share],
                    }));
                    continue;
                }
                Some(Sign::Picture) => GlyphKey::Sign(cell.ch),
                None => match &cell.zerowidth {
                    None => GlyphKey::Char {
                        ch: cell.ch,
                        bold: cell.bold,
                        italic: cell.italic,
                        wide: cell.wide,
                    },
                    Some(marks) => GlyphKey::Text {
                        text: std::iter::once(&cell.ch).chain(marks).collect(),
                        bold: cell.bold,
                        italic: cell.italic,
                        wide: cell.wide,
                    },
                },
            };
            let cached = self.atlas.get_or_rasterize(&key);
            if !cached.empty {
                self.glyphs.push(instance(&cached, x, y, fg));
            }
        }
    }

    /// The line under a character that begins in column `col` and is `width`
    /// wide. It stays in the cell, and below the baseline as far as there is
    /// room.
    fn underline(
        &mut self,
        style: Underline,
        (x, y): (f32, f32),
        (col, width): (u16, f32),
        color: Rgba,
    ) {
        let m = self.atlas.metrics;
        let t = m.underline_thickness_px;
        let baseline = m.height_px - m.descent_px;
        let top = |height: f32| {
            let top = (m.underline_y_px - t).max(baseline + t);
            y + top.min(m.height_px - height).max(0.0)
        };
        let color_of = color.to_array();
        let mut rect = |from: f32, width: f32, y: f32| {
            self.fg_quads.push(QuadInstance {
                pos: [x + from, y],
                size: [width, t],
                color: color_of,
            });
        };
        // How long a dot or a dash is. The gaps are as long.
        let part = match style {
            Underline::None => return,
            Underline::Single => return rect(0.0, width, y + m.underline_y_px),
            Underline::Double => {
                let top = top(t * 3.0);
                rect(0.0, width, top);
                rect(0.0, width, top + t * 2.0);
                return;
            }
            Underline::Curly => {
                let top = top(curl_height(t as u32) as f32);
                let wave = self.atlas.get_or_rasterize(&GlyphKey::Curl);
                if !wave.empty {
                    let cells = (width / m.width_px) as u32;
                    self.glyphs.extend(
                        (0..cells).map(|n| instance(&wave, x + n as f32 * m.width_px, top, color)),
                    );
                }
                return;
            }
            Underline::Dotted => t,
            Underline::Dashed => t * 2.0,
        };
        // Counted from the first column of the row, so that the step is the
        // same over all cells whatever their width.
        let step = part * 2.0;
        let mut at = -(f32::from(col) * m.width_px).rem_euclid(step);
        while at < width {
            let (from, to) = (at.max(0.0), (at + part).min(width));
            if from < to {
                rect(from, to - from, y + m.underline_y_px);
            }
            at += step;
        }
    }

    /// Encode a full frame into `target`; returns the uncommitted command buffer.
    fn encode(
        &mut self,
        target: &ProtocolObject<dyn MTLTexture>,
        snapshot: &RenderSnapshot,
        drawable_w: u32,
        drawable_h: u32,
    ) -> Option<Retained<ProtocolObject<dyn MTLCommandBuffer>>> {
        let m = self.atlas.metrics;
        let pad_x = (PAD_X_PT * m.scale).round();
        let pad_y = (PAD_Y_PT * m.scale).round();
        let default_bg = snapshot.background;
        let cursor = snapshot.cursor;

        // When the atlas throws out glyphs on the way, what was listed before
        // points at a texture that is gone.
        self.atlas.begin_frame();
        for _ in 0..GlyphAtlas::MOST_PASSES {
            let generation = self.atlas.generation();
            self.list_cells(snapshot, pad_x, pad_y);
            if self.atlas.generation() == generation {
                break;
            }
        }

        // 4. Cursor quad.
        if cursor.visible {
            let cx = pad_x + cursor.col as f32 * m.width_px;
            let cy = pad_y + cursor.row as f32 * m.height_px;
            let width = m.width_px * if cursor.wide { 2.0 } else { 1.0 };
            let col_arr = snapshot.cursor_color.to_array();
            if !snapshot.focused {
                // Hollow 1pt outline when unfocused.
                let t = m.scale.max(1.0);
                self.fg_quads.push(QuadInstance {
                    pos: [cx, cy],
                    size: [width, t],
                    color: col_arr,
                });
                self.fg_quads.push(QuadInstance {
                    pos: [cx, cy + m.height_px - t],
                    size: [width, t],
                    color: col_arr,
                });
                self.fg_quads.push(QuadInstance {
                    pos: [cx, cy],
                    size: [t, m.height_px],
                    color: col_arr,
                });
                self.fg_quads.push(QuadInstance {
                    pos: [cx + width - t, cy],
                    size: [t, m.height_px],
                    color: col_arr,
                });
            } else {
                match cursor.shape {
                    CursorStylePref::Block => {
                        self.bg_quads.push(QuadInstance {
                            pos: [cx, cy],
                            size: [width, m.height_px],
                            color: col_arr,
                        });
                    }
                    CursorStylePref::Bar => {
                        let w = (2.0 * m.scale).round().max(2.0);
                        self.fg_quads.push(QuadInstance {
                            pos: [cx, cy],
                            size: [w, m.height_px],
                            color: col_arr,
                        });
                    }
                    CursorStylePref::Underline => {
                        let h = (2.0 * m.scale).round().max(2.0);
                        self.fg_quads.push(QuadInstance {
                            pos: [cx, cy + m.height_px - h],
                            size: [width, h],
                            color: col_arr,
                        });
                    }
                }
            }
        }

        // 5. Minimal overlay scrollbar thumb when scrolled up into scrollback.
        if let Some(thumb) = scrollbar_thumb(
            drawable_w as f32,
            drawable_h as f32,
            pad_y,
            m.scale,
            snapshot.rows,
            snapshot.history_size,
            snapshot.display_offset,
        ) {
            self.fg_quads.push(QuadInstance {
                pos: [thumb.x, thumb.y],
                size: [thumb.width, thumb.height],
                color: snapshot.scrollbar_thumb.to_array(),
            });
        }

        self.leave_buffers_in_use();

        // Combine bg_quads + fg_quads into one GPU quad buffer (bg first, then fg).
        let bg_count = self.bg_quads.len();
        let fg_count = self.fg_quads.len();
        let total_quads = bg_count + fg_count;
        self.ensure_quad_buffer(total_quads);
        if total_quads > 0
            && let Some(ref buf) = self.quad_buf
        {
            let dst = buf.contents().as_ptr() as *mut QuadInstance;
            unsafe {
                if bg_count > 0 {
                    std::ptr::copy_nonoverlapping(self.bg_quads.as_ptr(), dst, bg_count);
                }
                if fg_count > 0 {
                    std::ptr::copy_nonoverlapping(
                        self.fg_quads.as_ptr(),
                        dst.add(bg_count),
                        fg_count,
                    );
                }
            }
        }

        let glyph_count = self.glyphs.len();
        self.ensure_glyph_buffer(glyph_count);
        if glyph_count > 0
            && let Some(ref buf) = self.glyph_buf
        {
            let dst = buf.contents().as_ptr() as *mut GlyphInstance;
            unsafe {
                std::ptr::copy_nonoverlapping(self.glyphs.as_ptr(), dst, glyph_count);
            }
        }

        let cmd_buf = self.queue.commandBuffer()?;

        let pass = MTLRenderPassDescriptor::renderPassDescriptor();
        let color_att = unsafe { pass.colorAttachments().objectAtIndexedSubscript(0) };
        color_att.setTexture(Some(target));
        color_att.setLoadAction(MTLLoadAction::Clear);
        color_att.setStoreAction(MTLStoreAction::Store);
        color_att.setClearColor(MTLClearColor {
            red: default_bg.r as f64,
            green: default_bg.g as f64,
            blue: default_bg.b as f64,
            alpha: 1.0,
        });

        let encoder = cmd_buf.renderCommandEncoderWithDescriptor(&pass)?;

        encoder.setViewport(MTLViewport {
            originX: 0.0,
            originY: 0.0,
            width: drawable_w as f64,
            height: drawable_h as f64,
            znear: 0.0,
            zfar: 1.0,
        });

        let vp = ViewportUniform {
            width: drawable_w as f32,
            height: drawable_h as f32,
            _pad: [0.0, 0.0],
        };
        let vp_ptr = NonNull::from(&vp).cast::<std::ffi::c_void>();

        // Pass 1a: Background + selection + block cursor quads.
        if bg_count > 0
            && let Some(ref buf) = self.quad_buf
        {
            encoder.setRenderPipelineState(&self.quad_pipeline);
            unsafe {
                encoder.setVertexBytes_length_atIndex(
                    vp_ptr,
                    std::mem::size_of::<ViewportUniform>(),
                    0,
                );
                encoder.setVertexBuffer_offset_atIndex(Some(buf.as_ref()), 0, 1);
                encoder.drawPrimitives_vertexStart_vertexCount_instanceCount(
                    MTLPrimitiveType::Triangle,
                    0,
                    6,
                    bg_count,
                );
            }
        }

        // Pass 2: Text & emoji glyphs.
        if glyph_count > 0
            && let Some(ref buf) = self.glyph_buf
        {
            encoder.setRenderPipelineState(&self.glyph_pipeline);
            unsafe {
                encoder.setVertexBytes_length_atIndex(
                    vp_ptr,
                    std::mem::size_of::<ViewportUniform>(),
                    0,
                );
                encoder.setVertexBuffer_offset_atIndex(Some(buf.as_ref()), 0, 1);
                encoder.setFragmentTexture_atIndex(Some(self.atlas.mono.texture.as_ref()), 0);
                encoder.setFragmentTexture_atIndex(Some(self.atlas.color.texture.as_ref()), 1);
                encoder.drawPrimitives_vertexStart_vertexCount_instanceCount(
                    MTLPrimitiveType::Triangle,
                    0,
                    6,
                    glyph_count,
                );
            }
        }

        // Pass 1b: Foreground decorations, geometric blocks/box-drawing, beam/underline cursor, scrollbar.
        if fg_count > 0
            && let Some(ref buf) = self.quad_buf
        {
            encoder.setRenderPipelineState(&self.quad_pipeline);
            unsafe {
                encoder.setVertexBytes_length_atIndex(
                    vp_ptr,
                    std::mem::size_of::<ViewportUniform>(),
                    0,
                );
                encoder.setVertexBuffer_offset_atIndex(
                    Some(buf.as_ref()),
                    bg_count * std::mem::size_of::<QuadInstance>(),
                    1,
                );
                encoder.drawPrimitives_vertexStart_vertexCount_instanceCount(
                    MTLPrimitiveType::Triangle,
                    0,
                    6,
                    fg_count,
                );
            }
        }

        encoder.endEncoding();
        self.last_frame = Some(cmd_buf.clone());
        Some(cmd_buf)
    }

    /// A busy GPU may not have read the buffers of the last frame yet. They are
    /// left to that frame then, and this one gets its own.
    fn leave_buffers_in_use(&mut self) {
        let done = [
            MTLCommandBufferStatus::Completed,
            MTLCommandBufferStatus::Error,
        ];
        if let Some(last) = self.last_frame.take()
            && !done.contains(&last.status())
        {
            (self.quad_buf, self.quad_cap) = (None, 0);
            (self.glyph_buf, self.glyph_cap) = (None, 0);
        }
    }

    fn ensure_quad_buffer(&mut self, needed: usize) {
        if needed <= self.quad_cap {
            return;
        }
        let next_cap = needed.next_power_of_two().max(512);
        let bytes = next_cap * std::mem::size_of::<QuadInstance>();
        self.quad_buf = self
            .device
            .newBufferWithLength_options(bytes, MTLResourceOptions::StorageModeShared);
        self.quad_cap = if self.quad_buf.is_some() { next_cap } else { 0 };
    }

    fn ensure_glyph_buffer(&mut self, needed: usize) {
        if needed <= self.glyph_cap {
            return;
        }
        let next_cap = needed.next_power_of_two().max(1024);
        let bytes = next_cap * std::mem::size_of::<GlyphInstance>();
        self.glyph_buf = self
            .device
            .newBufferWithLength_options(bytes, MTLResourceOptions::StorageModeShared);
        self.glyph_cap = if self.glyph_buf.is_some() {
            next_cap
        } else {
            0
        };
    }
}

fn build_pipeline(
    device: &ProtocolObject<dyn MTLDevice>,
    library: &ProtocolObject<dyn MTLLibrary>,
    vert_name: &str,
    frag_name: &str,
    premultiplied_color_capable: bool,
) -> Result<Retained<ProtocolObject<dyn MTLRenderPipelineState>>, String> {
    let v_fn = library
        .newFunctionWithName(&NSString::from_str(vert_name))
        .ok_or_else(|| format!("missing Metal shader function {vert_name}"))?;
    let f_fn = library
        .newFunctionWithName(&NSString::from_str(frag_name))
        .ok_or_else(|| format!("missing Metal shader function {frag_name}"))?;

    let desc = MTLRenderPipelineDescriptor::new();
    desc.setVertexFunction(Some(&v_fn));
    desc.setFragmentFunction(Some(&f_fn));
    let color_att = unsafe { desc.colorAttachments().objectAtIndexedSubscript(0) };
    color_att.setPixelFormat(MTLPixelFormat::BGRA8Unorm);
    color_att.setBlendingEnabled(true);
    color_att.setRgbBlendOperation(MTLBlendOperation::Add);
    color_att.setAlphaBlendOperation(MTLBlendOperation::Add);
    color_att.setSourceRGBBlendFactor(if premultiplied_color_capable {
        MTLBlendFactor::One
    } else {
        MTLBlendFactor::SourceAlpha
    });
    color_att.setDestinationRGBBlendFactor(MTLBlendFactor::OneMinusSourceAlpha);
    color_att.setSourceAlphaBlendFactor(if premultiplied_color_capable {
        MTLBlendFactor::One
    } else {
        MTLBlendFactor::SourceAlpha
    });
    color_att.setDestinationAlphaBlendFactor(MTLBlendFactor::OneMinusSourceAlpha);

    device
        .newRenderPipelineStateWithDescriptor_error(&desc)
        .map_err(|e| format!("failed to build Metal pipeline {vert_name}: {e}"))
}

fn instance(glyph: &CachedGlyph, x: f32, y: f32, color: Rgba) -> GlyphInstance {
    GlyphInstance {
        pos: [x + glyph.offset_x, y + glyph.offset_y],
        size: [glyph.width_px, glyph.height_px],
        uv: glyph.uv,
        color: color.to_array(),
        is_color: u32::from(glyph.is_color),
        _pad: [0; 3],
    }
}

/// No picture of several cells begins with a character below this one.
const FIRST_JOINED: char = '\u{203c}';
const JOINER: char = '\u{200d}';
/// The longest that Unicode lists has seven parts. Every length is tried, so
/// there has to be an end to it.
const MOST_JOINED: usize = 10;

fn is_flag_letter(ch: char) -> bool {
    matches!(ch, '\u{1f1e6}'..='\u{1f1ff}')
}

fn is_skin_tone(ch: char) -> bool {
    matches!(ch, '\u{1f3fb}'..='\u{1f3ff}')
}

struct Joined {
    glyph: Option<CachedGlyph>,
    /// The cell after those that were looked at.
    end: usize,
}

/// The picture that begins in the cell `at` and goes on in those beside it: a
/// flag, an emoji with a skin tone, or several that are joined. The grid has
/// each part in cells of its own.
fn joined(cells: &[RenderCell], at: usize, atlas: &mut GlyphAtlas) -> Joined {
    let after = |at: usize| at + 1 + usize::from(cells.get(at + 1).is_some_and(|c| c.wide_spacer));
    // The cell beside `cells[at]`, if it belongs to the same picture.
    let more = |at: usize, flag: bool| {
        let (cell, next) = (&cells[at], cells.get(after(at))?);
        let beside = next.row == cell.row && next.col == cell.col + 1 + u16::from(cell.wide);
        let marks = cell.zerowidth.as_deref().unwrap_or_default();
        let belongs = if flag {
            is_flag_letter(next.ch)
        } else {
            (marks.last() == Some(&JOINER) && next.ch != ' ')
                || (is_skin_tone(next.ch) && !is_skin_tone(cell.ch))
        };
        (beside && belongs).then_some(after(at))
    };
    let mut text = String::new();
    let mut add = |at: usize| {
        text.push(cells[at].ch);
        text.extend(cells[at].zerowidth.iter().flatten());
        text.len()
    };

    // How long the text is with each further part, and the cell after that.
    let mut ends = Vec::new();
    let flag = is_flag_letter(cells[at].ch);
    let mut last = at;
    while ends.len() + 1 < if flag { 2 } else { MOST_JOINED }
        && let Some(part) = more(last, flag)
    {
        if last == at {
            add(at);
        }
        ends.push((add(part), after(part)));
        last = part;
    }
    // What the font has no picture for may begin with something it has.
    for &(length, end) in ends.iter().rev() {
        text.truncate(length);
        let glyph = atlas.get_or_rasterize(&GlyphKey::Joined(text.clone()));
        if !glyph.empty {
            let glyph = Some(glyph);
            return Joined { glyph, end };
        }
    }
    Joined {
        glyph: None,
        // Flags are counted in pairs, also where two letters are none.
        end: if flag { after(last) } else { at + 1 },
    }
}

#[cfg(test)]
#[allow(clippy::expect_used, clippy::unwrap_used, clippy::panic)]
mod tests {
    use super::*;
    use crate::theme::{Contrast, TerminalPalette};
    use crate::vt::{RenderCursor, TerminalEngine};
    use objc2_metal::{
        MTLOrigin, MTLRegion, MTLSize, MTLStorageMode, MTLTextureDescriptor, MTLTextureUsage,
    };
    use std::panic::{AssertUnwindSafe, catch_unwind};
    use std::time::{Duration, Instant};

    fn font(size_pt: f64) -> FontRequest {
        FontRequest {
            size_pt,
            ..FontRequest::default()
        }
    }

    /// A renderer for a test that draws, or `None` with a notice on a machine
    /// that has no Metal device.
    fn test_renderer(font_size_pt: f64, scale: f32) -> Option<MetalRenderer> {
        if MTLCreateSystemDefaultDevice().is_none() {
            eprintln!("skipped: no Metal device");
            return None;
        }
        Some(MetalRenderer::new(&font(font_size_pt), scale).expect("renderer"))
    }

    /// Draws `snap` through the production `encode()` into an offscreen
    /// texture of `w` x `h` device pixels and returns its BGRA bytes.
    fn render_offscreen(r: &mut MetalRenderer, snap: &RenderSnapshot, w: u32, h: u32) -> Vec<u8> {
        let tex = offscreen_texture(r, w, h);
        let cmd = r.encode(&tex, snap, w, h).expect("encode");
        cmd.commit();
        cmd.waitUntilCompleted();
        pixels(&tex)
    }

    fn offscreen_texture(
        r: &MetalRenderer,
        w: u32,
        h: u32,
    ) -> Retained<ProtocolObject<dyn MTLTexture>> {
        let desc = unsafe {
            MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                MTLPixelFormat::BGRA8Unorm,
                w as usize,
                h as usize,
                false,
            )
        };
        desc.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
        desc.setStorageMode(MTLStorageMode::Shared);
        r.device().newTextureWithDescriptor(&desc).expect("texture")
    }

    /// The BGRA bytes of a texture the GPU has drawn.
    fn pixels(tex: &ProtocolObject<dyn MTLTexture>) -> Vec<u8> {
        let (width, height) = (tex.width(), tex.height());
        let mut px = vec![0u8; width * height * 4];
        let region = MTLRegion {
            origin: MTLOrigin { x: 0, y: 0, z: 0 },
            size: MTLSize {
                width,
                height,
                depth: 1,
            },
        };
        unsafe {
            tex.getBytes_bytesPerRow_fromRegion_mipmapLevel(
                NonNull::new(px.as_mut_ptr().cast()).unwrap(),
                width * 4,
                region,
                0,
            );
        }
        px
    }

    /// An engine of `cols` x `rows` holding `history` lines above the screen.
    fn engine_with_history(cols: usize, rows: usize, history: usize) -> TerminalEngine {
        let mut engine = TerminalEngine::new(cols, rows, 10_000);
        for i in 0..history + rows {
            engine.feed(format!("history line {i}\r\n").as_bytes());
        }
        engine
    }

    /// A pane shorter than the scrollbar's smallest thumb must still draw while
    /// it is scrolled up: at 2..=39 pt the thumb height used to be clamped
    /// between a minimum that was larger than the maximum, which panics.
    #[test]
    fn scrolled_up_pane_draws_at_every_height() {
        let mut panicked = Vec::new();
        let mut frames = 0u32;
        for scale in [1.0f32, 2.0] {
            let Some(mut r) = test_renderer(12.5, scale) else {
                return;
            };
            let cell_h_pt = r.metrics().height_pt;
            for h_pt in 2u32..=120 {
                let fitted_rows = ((h_pt as f32 - PAD_Y_PT * 2.0) / cell_h_pt)
                    .floor()
                    .max(1.0);
                // The grid that fits the pane, and a taller grid that the pane clips.
                for rows in [fitted_rows as usize, 45] {
                    let mut engine = engine_with_history(69, rows, 100);
                    let dw = (600.0 * scale) as u32;
                    let dh = (h_pt as f32 * scale).round() as u32;
                    for scrolled_up in [true, false] {
                        if scrolled_up {
                            engine.scroll_display(3);
                        } else {
                            engine.scroll_to_bottom();
                        }
                        let snap = engine.snapshot(true, true);
                        frames += 1;
                        let drawn = catch_unwind(AssertUnwindSafe(|| {
                            render_offscreen(&mut r, &snap, dw, dh);
                        }));
                        if drawn.is_err() {
                            panicked.push((scale, h_pt, rows, scrolled_up));
                        }
                    }
                }
            }
        }
        assert!(
            panicked.is_empty(),
            "{} of {frames} frames panicked; (scale, height pt, rows, scrolled up): first {:?}, last {:?}",
            panicked.len(),
            panicked.first(),
            panicked.last()
        );
    }

    /// The thumb of an ordinary pane stays where it has always been drawn:
    /// a 600 x 300 pt pane at 2x, scrolled up three lines.
    #[test]
    fn scrollbar_thumb_of_a_normal_pane_keeps_its_rectangle() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let mut engine = engine_with_history(69, 18, 100);
        engine.scroll_display(3);
        let mut snap = engine.snapshot(true, true);
        assert_eq!((snap.history_size, snap.display_offset), (101, 3));
        // An opaque colour no cell uses, so the thumb can be found by colour.
        snap.scrollbar_thumb = Rgba::from_rgb(0xff, 0x00, 0xff);
        let (w, h) = (1200u32, 600u32);
        let px = render_offscreen(&mut r, &snap, w, h);

        let (mut x0, mut y0, mut x1, mut y1, mut count) = (u32::MAX, u32::MAX, 0, 0, 0u32);
        for y in 0..h {
            for x in 0..w {
                let i = ((y * w + x) * 4) as usize;
                if px[i] > 200 && px[i + 1] < 50 && px[i + 2] > 200 {
                    (x0, y0, x1, y1) = (x0.min(x), y0.min(y), x1.max(x), y1.max(y));
                    count += 1;
                }
            }
        }
        assert_eq!(
            (x0, y0, x1, y1),
            (1186, 484, 1193, 569),
            "thumb pixels cover columns {x0}..={x1}, rows {y0}..={y1}"
        );
        assert_eq!(
            count,
            (x1 - x0 + 1) * (y1 - y0 + 1),
            "the thumb is a solid rectangle"
        );
    }

    /// Growing the glyph buffer is one buffer allocation. It happens inside a
    /// frame, the first one with more glyphs than any before it, so anything
    /// heavier (building a second renderer, say) is a hitch the user sees.
    #[test]
    fn growing_the_glyph_buffer_is_only_an_allocation() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let mut fastest = Duration::MAX;
        for _ in 0..20 {
            r.glyph_cap = 0;
            r.glyph_buf = None;
            let start = Instant::now();
            r.ensure_glyph_buffer(2000);
            fastest = fastest.min(start.elapsed());
            assert_eq!(r.glyph_cap, 2048);
            assert!(r.glyph_buf.is_some());
        }
        eprintln!("glyph buffer growth to 2048 instances, fastest of 20: {fastest:?}");
        assert!(
            fastest < Duration::from_micros(200),
            "growing the glyph buffer took {fastest:?}"
        );
    }

    /// The GPU has not begun with a frame yet when the next one is made, as when
    /// something else keeps it busy. Each shows its own text.
    #[test]
    fn a_frame_the_gpu_is_not_done_with_keeps_its_text() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let (w, h) = (900, 400);
        let mut engine = TerminalEngine::new(50, 12, 100);
        let frames = ["\x1b[44mfirst", "\x1b[2J\x1b[H\x1b[41m and then another"].map(|text| {
            engine.feed(text.as_bytes());
            engine.snapshot(true, true)
        });
        let alone = frames.each_ref().map(|f| render_offscreen(&mut r, f, w, h));
        assert_ne!(alone[0], alone[1]);
        let waiting = frames.each_ref().map(|frame| {
            let tex = offscreen_texture(&r, w, h);
            (r.encode(&tex, frame, w, h).expect("encode"), tex)
        });
        for (frame, _) in &waiting {
            frame.commit();
        }
        for ((frame, tex), alone) in waiting.iter().zip(&alone) {
            frame.waitUntilCompleted();
            assert!(
                pixels(tex) == *alone,
                "a frame shows what another one is to"
            );
        }
        // It takes new buffers only then.
        let kept = r.glyph_buf.clone();
        render_offscreen(&mut r, &frames[0], w, h);
        assert!(kept.is_some() && r.glyph_buf == kept);
    }

    /// Run in a release build, with nothing else going on:
    /// `cargo test --release -p terminal-metal --lib -- --ignored --nocapture what_a_frame_costs`
    #[test]
    #[ignore = "measures time, and only a release build's is worth anything"]
    fn what_a_frame_costs() {
        const COLS: usize = 200;
        const ROWS: usize = 60;
        const FRAMES: usize = 600;
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let (w, h) = (3100, 2100);
        let target = offscreen_texture(&r, w, h);

        let mut build = Vec::new();
        let mut gradient = Vec::new();
        for n in 0..20_000 {
            for word in ["error", "src/main.rs", "expected", "found"] {
                let colour = 16 + n % 200;
                build.extend_from_slice(
                    format!(
                        "\x1b[1;31m{word}\x1b[0m \x1b[38;5;{colour}m{n}\x1b[39m \x1b[2mnote\x1b[22m \x1b[4;44;37mfile\x1b[0m "
                    )
                    .as_bytes(),
                );
            }
            build.extend_from_slice(b"\r\n");
        }
        for n in 0..6_000 {
            for col in 0..COLS {
                let (red, green) = (n * 7 % 256, col * 255 / COLS);
                gradient.extend_from_slice(format!("\x1b[38;2;{red};{green};90ma").as_bytes());
            }
        }
        let held = TerminalPalette {
            contrast: Contrast::All,
            minimum_contrast: 4.5,
            ..TerminalPalette::default()
        };
        for (name, output, palette) in [
            ("build log", build, TerminalPalette::default()),
            (
                "24-bit colours",
                gradient.clone(),
                TerminalPalette::default(),
            ),
            ("24-bit colours held to a contrast", gradient, held),
        ] {
            let mut engine = TerminalEngine::new(COLS, ROWS, 10_000);
            engine.set_palette(palette);
            let mut draw = |engine: &TerminalEngine, took: &mut Vec<Duration>| {
                let start = Instant::now();
                let frame = engine.snapshot(true, true);
                let cmd = r.encode(&target, &frame, w, h).expect("encode");
                took.push(start.elapsed());
                cmd.commit();
                cmd.waitUntilCompleted();
            };
            let show = |what: &str, mut took: Vec<Duration>| {
                // Glyphs are drawn for the first time in the first frames.
                took.drain(..10);
                took.sort_unstable();
                let ms = |at: usize| took[at].as_secs_f64() * 1e3;
                println!(
                    "{name}, {what}: one in ten below {:.3} ms, half below {:.3} ms, \
                     99 of 100 below {:.2} ms, the longest {:.2} ms",
                    ms(took.len() / 10),
                    ms(took.len() / 2),
                    ms(took.len() * 99 / 100),
                    ms(took.len() - 1),
                );
            };

            let mut flood = Vec::new();
            for read in output.chunks(output.len() / FRAMES) {
                engine.feed(read);
                draw(&engine, &mut flood);
            }
            show("a frame in a flood", flood);

            let mut scroll = Vec::new();
            for _ in 0..FRAMES {
                engine.scroll_display(3);
                draw(&engine, &mut scroll);
            }
            show("a frame while scrolling", scroll);
        }
    }

    fn cell(col: u16, row: u16, ch: char, fg: Rgba, bg: Rgba) -> RenderCell {
        RenderCell {
            col,
            row,
            ch,
            zerowidth: None,
            fg,
            bg,
            bold: false,
            italic: false,
            underline: Underline::None,
            underline_color: None,
            strikeout: false,
            wide: false,
            wide_spacer: false,
            selected: false,
            search_match: false,
            search_active: false,
        }
    }

    /// A frame of wide cells, one glyph each. There are always the same empty
    /// cells around a glyph, so none reaches into the picture of another.
    struct Spread {
        glyphs: Vec<char>,
        per_row: usize,
    }

    impl Spread {
        const COLS: usize = 3;
        const ROWS: usize = 2;

        fn new(glyphs: impl IntoIterator<Item = char>) -> Self {
            Self {
                glyphs: glyphs.into_iter().collect(),
                per_row: 50,
            }
        }

        /// The frame with only the glyphs of `part`, each in its own place.
        fn snapshot(&self, part: std::ops::Range<usize>) -> RenderSnapshot {
            let bg = Rgba::from_rgb(0x0d, 0x0d, 0x0d);
            let fg = Rgba::from_rgb(0xff, 0xff, 0xff);
            let cells = part
                .map(|i| RenderCell {
                    wide: true,
                    ..cell(
                        (i % self.per_row * Self::COLS) as u16,
                        (i / self.per_row * Self::ROWS) as u16,
                        self.glyphs[i],
                        fg,
                        bg,
                    )
                })
                .collect();
            RenderSnapshot {
                cols: self.per_row * Self::COLS,
                rows: self.glyphs.len().div_ceil(self.per_row) * Self::ROWS,
                background: bg,
                cursor_color: fg,
                cursor_text: bg,
                selection_bg: bg,
                search_match_bg: bg,
                search_active_bg: bg,
                scrollbar_thumb: bg,
                cells,
                cursor: RenderCursor {
                    col: 0,
                    row: 0,
                    shape: CursorStylePref::Bar,
                    visible: false,
                    wide: false,
                },
                display_offset: 0,
                history_size: 0,
                focused: true,
                alt_screen: false,
            }
        }

        fn draw(&self, r: &mut MetalRenderer, part: std::ops::Range<usize>) -> Vec<u8> {
            let (w, h) = self.size(&r.metrics());
            render_offscreen(r, &self.snapshot(part), w, h)
        }

        fn size(&self, m: &CellMetrics) -> (u32, u32) {
            let whole = self.snapshot(0..0);
            (
                (whole.cols as f32 * m.width_px + 4.0 * PAD_X_PT * m.scale) as u32,
                (whole.rows as f32 * m.height_px + 4.0 * PAD_Y_PT * m.scale) as u32,
            )
        }

        /// What each glyph's place in `px` shows, with half of the empty cells
        /// around it.
        fn places<'a>(
            &'a self,
            px: &'a [u8],
            m: &'a CellMetrics,
        ) -> impl Iterator<Item = Vec<&'a [u8]>> {
            let w = self.size(m).0 as usize;
            let left = (PAD_X_PT * m.scale).round() - m.width_px * 0.5;
            let top = (PAD_Y_PT * m.scale).round() - m.height_px * 0.5;
            (0..self.glyphs.len()).map(move |i| {
                let x = left + (i % self.per_row * Self::COLS) as f32 * m.width_px;
                let y = top + (i / self.per_row * Self::ROWS) as f32 * m.height_px;
                let x0 = x.max(0.0) as usize;
                let x1 = (x + Self::COLS as f32 * m.width_px) as usize;
                let y0 = y.max(0.0) as usize;
                let y1 = (y + Self::ROWS as f32 * m.height_px) as usize;
                (y0..y1)
                    .map(|y| &px[(y * w + x0) * 4..(y * w + x1) * 4])
                    .collect()
            })
        }

        /// How many glyphs of `px` are not what a renderer draws that never has
        /// more than a few of them, and how many of those are not there at all.
        fn wrong(&self, px: &[u8], m: &CellMetrics) -> (usize, usize) {
            const FEW: usize = 200;
            let mut missing = 0;
            let mut wrong = 0;
            let mut few = test_renderer(12.5, m.scale).expect("a second renderer");
            for from in (0..self.glyphs.len()).step_by(FEW) {
                few.atlas.clear_cache();
                let part = from..(from + FEW).min(self.glyphs.len());
                let right = self.draw(&mut few, part.clone());
                let both = self.places(px, m).zip(self.places(&right, m));
                for (is, should_be) in both.skip(from).take(part.len()) {
                    let ink = |rows: &[&[u8]]| {
                        let mut pixels = rows.iter().flat_map(|row| row.as_chunks::<4>().0);
                        pixels.any(|px| px[..3] != [0x0d; 3])
                    };
                    assert!(ink(&should_be), "the reference has no picture of a glyph");
                    if is != should_be {
                        wrong += 1;
                        missing += usize::from(!ink(&is));
                    }
                }
            }
            (wrong, missing)
        }
    }

    fn ideographs(from: u32, count: u32) -> impl Iterator<Item = char> {
        (from..from + count).filter_map(|i| char::from_u32(0x4e00 + i))
    }

    /// The sides of the textures for text and for emoji.
    fn sides(r: &MetalRenderer) -> (usize, usize) {
        (r.atlas.mono.texture.width(), r.atlas.color.texture.width())
    }

    /// The atlas is full of the glyphs of earlier frames. One that brings new
    /// ones begins with some that are still there.
    #[test]
    fn a_frame_that_fills_the_atlas_shows_the_right_glyphs() {
        // With few glyphs in a frame the atlas is only full of old ones. With
        // many it is too small.
        for (per_frame, sides_after) in [(380, (2048, 1024)), (1_900, (4096, 1024))] {
            let Some(mut r) = test_renderer(12.5, 2.0) else {
                return;
            };
            let m = r.metrics();
            let before = Spread::new(ideographs(0, 1_900));
            for from in (0..1_900).step_by(per_frame) {
                before.draw(&mut r, from..from + per_frame);
            }
            assert_eq!(sides(&r), (2048, 1024), "it was full before its time");
            let frame = Spread::new(ideographs(0, 100).chain(ideographs(5_000, 250)));
            let px = frame.draw(&mut r, 0..350);
            assert_eq!(frame.wrong(&px, &m), (0, 0), "(wrong, missing) of 350");
            assert_eq!(sides(&r), sides_after, "{per_frame} in each frame");
        }
    }

    /// More glyphs in one frame than the atlas has room for.
    #[test]
    fn a_frame_with_more_glyphs_than_the_atlas_holds_shows_them_all() {
        // Full of old glyphs it makes room for the frame first, and finds out
        // only then that this is not enough.
        for old in [0, 1_500] {
            let Some(mut r) = test_renderer(12.5, 2.0) else {
                return;
            };
            let m = r.metrics();
            let before = Spread::new(ideographs(5_000, old));
            for from in (0..old as usize).step_by(300) {
                before.draw(&mut r, from..from + 300);
            }
            let frame = Spread::new(ideographs(0, 2_300));
            let px = frame.draw(&mut r, 0..2_300);
            assert_eq!(frame.wrong(&px, &m), (0, 0), "(wrong, missing) of 2300");
            assert_eq!(sides(&r), (4096, 1024), "{old} old ones");
        }
    }

    /// Text and emoji have a texture each, and one frame can fill both.
    #[test]
    fn a_frame_that_fills_both_textures_shows_the_right_glyphs() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let m = r.metrics();
        let emoji = (0x1f300u32..0x1f321).chain(0x1f330..0x1f394);
        let emoji = emoji.chain(0x1f3a0..0x1f3cb).chain(0x1f3e0..0x1f3f1);
        let emoji = emoji.chain(0x1f400..0x1f4fe).chain(0x1f600..0x1f650);
        let emoji = emoji.chain(0x1f680..0x1f6c6).chain(0x1f90c..0x1fa00);
        let mut text = ideographs(0, 2_300);
        let mixed = emoji.filter_map(char::from_u32).flat_map(|emoji| {
            let some: Vec<char> = text.by_ref().take(3).collect();
            some.into_iter().chain([emoji])
        });
        let frame = Spread::new(mixed.collect::<Vec<_>>());
        let count = frame.glyphs.len();
        let px = frame.draw(&mut r, 0..count);
        assert_eq!(frame.wrong(&px, &m), (0, 0), "(wrong, missing) of {count}");
        assert_eq!(sides(&r), (4096, 2048));
    }

    /// Somebody reads on in a text in which hardly a character on the screen is
    /// like another. The atlas makes room once, and not every few steps, which
    /// is a stall each time.
    #[test]
    fn reading_on_in_a_long_text_does_not_draw_its_glyphs_again_and_again() {
        for down in [true, false] {
            let Some(mut r) = test_renderer(12.5, 2.0) else {
                return;
            };
            let before = r.atlas.generation();
            for step in 0..30u32 {
                let step = if down { step } else { 29 - step };
                let screen = Spread::new(ideographs(step * 40, 1_900));
                screen.draw(&mut r, 0..1_900);
            }
            assert_eq!(r.atlas.generation() - before, 1, "down: {down}");
        }
    }

    /// No texture is large enough for this frame. It is drawn all the same, with
    /// what there is room for, and the next one is right again.
    #[test]
    fn a_frame_too_large_for_any_atlas_is_drawn_and_the_next_one_is_right() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let m = r.metrics();
        r.atlas.mono.longest_side = 2048;
        let frame = Spread::new(ideographs(0, 2_300));
        let px = frame.draw(&mut r, 0..2_300);
        assert_ne!(frame.wrong(&px, &m), (0, 0), "there was room after all");
        let next = Spread::new(ideographs(0, 350));
        let px = next.draw(&mut r, 0..350);
        assert_eq!(next.wrong(&px, &m), (0, 0), "(wrong, missing) of 350");
        assert_eq!(sides(&r), (2048, 1024));
    }

    /// Renders a row of 'H' glyphs OFFSCREEN and reads the pixels back: every
    /// cell column must contain ink at its own position. A CPU/GPU instance
    /// stride mismatch (the `uint3` padding bug) scatters glyphs and fails this.
    #[test]
    fn rendered_glyph_row_lands_in_every_cell_column() {
        let mut r = MetalRenderer::new(&font(13.0), 2.0).expect("renderer");
        let m = r.metrics();
        let (w, h) = (1200u32, 300u32);
        let desc = unsafe {
            MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                MTLPixelFormat::BGRA8Unorm,
                w as usize,
                h as usize,
                false,
            )
        };
        desc.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
        desc.setStorageMode(MTLStorageMode::Shared);
        let tex = r.device().newTextureWithDescriptor(&desc).expect("texture");

        let bg = Rgba::from_rgb(0x0d, 0x0d, 0x0d);
        let fg = Rgba::from_rgb(0xff, 0xff, 0xff);
        let n_cols = 24u16;
        let cells: Vec<RenderCell> = (0..n_cols).map(|c| cell(c, 0, 'H', fg, bg)).collect();
        let snap = RenderSnapshot {
            cols: 100,
            rows: 20,
            background: bg,
            cursor_color: fg,
            cursor_text: bg,
            selection_bg: bg,
            search_match_bg: bg,
            search_active_bg: bg,
            scrollbar_thumb: bg,
            cells,
            cursor: RenderCursor {
                col: 0,
                row: 5,
                shape: CursorStylePref::Bar,
                visible: false,
                wide: false,
            },
            display_offset: 0,
            history_size: 0,
            focused: true,
            alt_screen: false,
        };
        let cmd = r.encode(&tex, &snap, w, h).expect("encode");
        cmd.commit();
        cmd.waitUntilCompleted();

        let mut px = vec![0u8; (w * h * 4) as usize];
        let region = MTLRegion {
            origin: MTLOrigin { x: 0, y: 0, z: 0 },
            size: MTLSize {
                width: w as usize,
                height: h as usize,
                depth: 1,
            },
        };
        unsafe {
            tex.getBytes_bytesPerRow_fromRegion_mipmapLevel(
                NonNull::new(px.as_mut_ptr().cast()).unwrap(),
                (w * 4) as usize,
                region,
                0,
            );
        }

        let pad_x = (PAD_X_PT * m.scale).round();
        let pad_y = (PAD_Y_PT * m.scale).round();
        let y0 = pad_y as u32;
        let y1 = (pad_y + m.height_px) as u32;
        for c in 0..n_cols {
            let x0 = (pad_x + c as f32 * m.width_px) as u32;
            let x1 = (pad_x + (c as f32 + 1.0) * m.width_px) as u32;
            let mut ink = 0u32;
            for y in y0..y1.min(h) {
                for x in x0..x1.min(w) {
                    let i = ((y * w + x) * 4) as usize;
                    if px[i + 2] > 128 {
                        ink += 1;
                    }
                }
            }
            assert!(
                ink > 8,
                "cell column {c} has no glyph ink (ink={ink}) — glyphs misplaced"
            );
        }
        // Row 3 was never drawn: must be pure background.
        let ys = (pad_y + 3.0 * m.height_px) as u32;
        let ye = (pad_y + 4.0 * m.height_px) as u32;
        for y in ys..ye {
            for x in 0..w.min(400) {
                let i = ((y * w + x) * 4) as usize;
                assert!(px[i + 2] < 64, "stray ink at ({x},{y}) in an empty row");
            }
        }
    }

    /// Verify glyph vertical orientation isn't inverted: 'L' has wider horizontal
    /// ink in its lower half (baseline foot) than in its upper half.
    /// Every shape of the cursor covers both columns of a wide character.
    #[test]
    fn the_cursor_on_a_wide_character_is_two_cells_wide() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let m = r.metrics();
        let (pad_x, pad_y) = (PAD_X_PT * m.scale, PAD_Y_PT * m.scale);
        for (shape, focused) in [
            (CursorStylePref::Block, true),
            (CursorStylePref::Underline, true),
            (CursorStylePref::Block, false),
        ] {
            for (text, columns) in [("漢", 2.0), ("a", 1.0)] {
                let mut engine = TerminalEngine::new(6, 1, 0);
                engine.set_cursor_style(shape);
                engine.feed(format!("{text}\r").as_bytes());
                let frame = engine.snapshot(focused, true);
                let w = (pad_x * 2.0 + m.width_px * 6.0) as u32;
                let px = render_offscreen(&mut r, &frame, w, (pad_y * 2.0 + m.height_px) as u32);
                let color = frame.cursor_color.to_rgb8();
                // The first and the last row of the cell: no character reaches
                // that far.
                let (top, bottom) = (pad_y as usize, (pad_y + m.height_px) as usize - 1);
                for y in [top, bottom] {
                    let drawn = (0..w as usize).filter(|x| {
                        let at = (y * w as usize + x) * 4;
                        px[at..at + 3] == [color[2], color[1], color[0]]
                    });
                    let drawn: Vec<usize> = drawn.collect();
                    if shape == CursorStylePref::Underline && y == top {
                        assert!(drawn.is_empty());
                        continue;
                    }
                    assert_eq!(drawn.first(), Some(&(pad_x as usize)));
                    assert_eq!(drawn.len() as f32, m.width_px * columns, "{text} {shape:?}");
                }
            }
        }
    }

    #[test]
    fn rendered_l_glyph_is_right_side_up() {
        let mut r = MetalRenderer::new(&font(16.0), 2.0).expect("renderer");
        let m = r.metrics();
        let (w, h) = (256u32, 160u32);
        let desc = unsafe {
            MTLTextureDescriptor::texture2DDescriptorWithPixelFormat_width_height_mipmapped(
                MTLPixelFormat::BGRA8Unorm,
                w as usize,
                h as usize,
                false,
            )
        };
        desc.setUsage(MTLTextureUsage::RenderTarget | MTLTextureUsage::ShaderRead);
        desc.setStorageMode(MTLStorageMode::Shared);
        let tex = r.device().newTextureWithDescriptor(&desc).expect("texture");

        let bg = Rgba::from_rgb(0x0d, 0x0d, 0x0d);
        let fg = Rgba::from_rgb(0xff, 0xff, 0xff);
        let snap = RenderSnapshot {
            cols: 12,
            rows: 4,
            background: bg,
            cursor_color: fg,
            cursor_text: bg,
            selection_bg: bg,
            search_match_bg: bg,
            search_active_bg: bg,
            scrollbar_thumb: bg,
            cells: vec![cell(0, 0, 'L', fg, bg)],
            cursor: RenderCursor {
                col: 0,
                row: 1,
                shape: CursorStylePref::Bar,
                visible: false,
                wide: false,
            },
            display_offset: 0,
            history_size: 0,
            focused: true,
            alt_screen: false,
        };
        let cmd = r.encode(&tex, &snap, w, h).expect("encode");
        cmd.commit();
        cmd.waitUntilCompleted();

        let mut px = vec![0u8; (w * h * 4) as usize];
        let region = MTLRegion {
            origin: MTLOrigin { x: 0, y: 0, z: 0 },
            size: MTLSize {
                width: w as usize,
                height: h as usize,
                depth: 1,
            },
        };
        unsafe {
            tex.getBytes_bytesPerRow_fromRegion_mipmapLevel(
                NonNull::new(px.as_mut_ptr().cast()).unwrap(),
                (w * 4) as usize,
                region,
                0,
            );
        }

        let pad_x = (PAD_X_PT * m.scale).round() as u32;
        let pad_y = (PAD_Y_PT * m.scale).round() as u32;
        let x0 = pad_x;
        let x1 = (pad_x + m.width_px as u32).min(w);
        let mid_y = pad_y + (m.height_px * 0.5) as u32;
        let bot_y = (pad_y + m.height_px as u32).min(h);
        let count_ink = |ya: u32, yb: u32| -> u32 {
            let mut n = 0;
            for y in ya..yb {
                for x in x0..x1 {
                    let i = ((y * w + x) * 4) as usize;
                    if px[i + 2] > 128 {
                        n += 1;
                    }
                }
            }
            n
        };
        let top_ink = count_ink(pad_y, mid_y);
        let bot_ink = count_ink(mid_y, bot_y);
        assert!(
            top_ink > 4 && bot_ink > top_ink,
            "L orientation wrong: top={top_ink}, bot={bot_ink}"
        );
    }

    #[test]
    fn metal_shaders_compile_and_coretext_rasterizes_glyphs() {
        let mut renderer = MetalRenderer::new(&font(13.0), 2.0).expect("MetalRenderer init");
        assert!(renderer.metrics().width_px > 4.0);
        assert!(renderer.metrics().height_px > 8.0);
        let (cols, rows) = renderer
            .grid_size_for_points(800.0, 500.0)
            .expect("an 800 x 500 pt pane holds a grid");
        assert!(cols > 40 && rows > 15);

        // Exercise ASCII, bold/italic, symbols, CJK, and color emoji rasterization.
        for (text, bold, italic, wide, expect_color) in [
            ("A", false, false, false, false),
            ("g", true, true, false, false),
            ("❯", false, false, false, false),
            ("漢", false, false, true, false),
            ("🚀", false, false, true, true),
        ] {
            let g = renderer.atlas.get_or_rasterize(&GlyphKey::Text {
                text: text.into(),
                bold,
                italic,
                wide,
            });
            assert!(!g.empty, "glyph {text:?} should have ink");
            assert_eq!(g.is_color, expect_color, "color mismatch for {text:?}");
        }
        // Verify Apple SF Mono also resolves cleanly via AppKit monospace font API.
        let mut sf = MetalRenderer::new(
            &FontRequest {
                family: "SF Mono".into(),
                ..font(13.0)
            },
            2.0,
        )
        .expect("SF Mono MetalRenderer");
        let sf_g = sf.atlas.get_or_rasterize(&GlyphKey::Text {
            text: "A".into(),
            bold: false,
            italic: false,
            wide: false,
        });
        assert!(!sf_g.empty);
    }

    /// What is in a cell and in half a cell around it, as the share of the
    /// text's color in each pixel. The text has to be white on black.
    struct Seen {
        rows: Vec<Vec<u8>>,
        left: usize,
        top: usize,
        width: usize,
        height: usize,
    }

    impl Seen {
        /// The pixel of the cell in this column and row.
        fn at(&self, x: usize, y: usize) -> u8 {
            self.rows[self.top + y][self.left + x]
        }

        fn column(&self, x: usize) -> Vec<u8> {
            (0..self.height).map(|y| self.at(x, y)).collect()
        }

        fn row(&self, y: usize) -> Vec<u8> {
            (0..self.width).map(|x| self.at(x, y)).collect()
        }

        fn stays_in_its_cell(&self) -> bool {
            let (right, bottom) = (self.left + self.width, self.top + self.height);
            let mut outside = self.rows.iter().enumerate().flat_map(|(y, row)| {
                row.iter().enumerate().filter_map(move |(x, &ink)| {
                    let within = (self.left..right).contains(&x) && (self.top..bottom).contains(&y);
                    (!within).then_some(ink)
                })
            });
            outside.all(|ink| ink == 0)
        }

        /// How many pieces the ink is in. Pixels that touch at a corner only
        /// are in two.
        fn pieces(&self) -> usize {
            let mut left: Vec<Vec<bool>> = (0..self.height)
                .map(|y| self.row(y).iter().map(|&ink| ink > 40).collect())
                .collect();
            let mut pieces = 0;
            for start in 0..self.width * self.height {
                let mut next = vec![(start % self.width, start / self.width)];
                pieces += usize::from(left[next[0].1][next[0].0]);
                while let Some((x, y)) = next.pop() {
                    if x < self.width && y < self.height && std::mem::take(&mut left[y][x]) {
                        let before = (x.wrapping_sub(1), y.wrapping_sub(1));
                        next.extend([(x + 1, y), (before.0, y), (x, y + 1), (x, before.1)]);
                    }
                }
            }
            pieces
        }
    }

    /// Draws each of the characters on its own, far from the others.
    fn see(r: &mut MetalRenderer, chars: impl IntoIterator<Item = char>) -> Vec<(char, Seen)> {
        let mut spread = Spread::new(chars);
        spread.per_row = 16;
        let mut snap = spread.snapshot(0..spread.glyphs.len());
        snap.background = Rgba::from_rgb(0, 0, 0);
        for cell in &mut snap.cells {
            (cell.wide, cell.bg) = (false, snap.background);
        }
        let m = r.metrics();
        let (w, h) = spread.size(&m);
        // A row of cells is free below the last one.
        let h = h + m.height_px as u32;
        let px = render_offscreen(r, &snap, w, h);
        let (width, height) = (m.width_px as usize, m.height_px as usize);
        let pad = |pt: f32| (pt * m.scale).round() as usize;
        let seen = |cell: &RenderCell| {
            let x = pad(PAD_X_PT) + usize::from(cell.col) * width;
            let y = pad(PAD_Y_PT) + usize::from(cell.row) * height;
            let (x0, y0) = (x.saturating_sub(width / 2), y.saturating_sub(height / 2));
            let rows = (y0..y + height + height / 2).map(|y| {
                let of = |x: usize| px[(y * w as usize + x) * 4];
                (x0..x + width + width / 2).map(of).collect()
            });
            Seen {
                rows: rows.collect(),
                left: x - x0,
                top: y - y0,
                width,
                height,
            }
        };
        snap.cells
            .iter()
            .map(|cell| (cell.ch, seen(cell)))
            .collect()
    }

    /// Cells of an odd and of an even width at each scale, in rows as high as
    /// the text and higher.
    ///
    /// 12.5 and 13.5 points are one of each on some Macs. A newer rasterizer
    /// rounds both to an even number of pixels at 1x, so the sizes go on until
    /// both parities have been seen. A cell has to be taller and wider than
    /// the margin the line test reads off its edges: a smaller one makes that
    /// range run backwards.
    fn cells_of_many_sizes() -> Option<Vec<(String, MetalRenderer)>> {
        let mut all = Vec::new();
        for scale in [1.0, 2.0] {
            let mut have = [false; 2];
            let mut size_pt = 12.0;
            let margin = scale as usize;
            while size_pt <= 36.0 && have != [true; 2] {
                let parity = {
                    let mut r = test_renderer(size_pt, scale)?;
                    let font = FontRequest {
                        line_height: 1.0,
                        ..font(size_pt)
                    };
                    r.update_font(&font, scale);
                    let m = r.metrics();
                    let wide = m.width_px as usize > 6 * margin;
                    let tall = m.height_px as usize > 10 * margin;
                    if wide && tall {
                        Some(m.width_px as usize % 2)
                    } else {
                        None
                    }
                };
                if let Some(parity) = parity
                    && !have[parity]
                {
                    have[parity] = true;
                    for line_height in [1.0, 1.4] {
                        let mut r = test_renderer(size_pt, scale)?;
                        let font = FontRequest {
                            line_height,
                            ..font(size_pt)
                        };
                        r.update_font(&font, scale);
                        let m = r.metrics();
                        let name = format!("{}x{} at {scale}x", m.width_px, m.height_px);
                        all.push((name, r));
                    }
                }
                size_pt += 0.5;
            }
            assert_eq!(have, [true; 2], "an odd and an even width at {scale}x");
        }
        Some(all)
    }

    /// Every line that leaves a cell is where the straight one of its weight
    /// is, so that it goes on in the next cell whatever stands there, and what
    /// meets in a cell hangs together.
    #[test]
    fn lines_go_on_from_cell_to_cell_and_meet() {
        const NONE: usize = 0;
        const LIGHT: usize = 1;
        const DOUBLE: usize = 3;
        let Some(sizes) = cells_of_many_sizes() else {
            return;
        };
        for (size, mut r) in sizes {
            let seen = see(&mut r, '\u{2500}'..='\u{257f}');
            let get = |ch: char| &seen.iter().find(|(of, _)| *of == ch).unwrap().1;
            let blank = vec![0u8; get('─').height];
            let rows = [
                blank,
                get('─').column(0),
                get('━').column(0),
                get('═').column(0),
            ];
            let blank = vec![0u8; get('─').width];
            let columns = [blank, get('│').row(0), get('┃').row(0), get('║').row(0)];
            let band = |line: &[u8]| {
                let from = line.iter().position(|&ink| ink > 0).unwrap();
                from..line.len() - line.iter().rev().position(|&ink| ink > 0).unwrap()
            };
            let t = r.metrics().scale as usize;
            for line in [&rows, &columns] {
                assert!(line.iter().flatten().all(|&ink| ink == 0 || ink == 255));
                let inked = |n: usize| line[n].iter().filter(|&&ink| ink > 0).count();
                assert_eq!([inked(1), inked(2), inked(3)], [t, t * 2, t * 2], "{size}");
                let [light, heavy, double] = [1, 2, 3].map(|n| band(&line[n]));
                assert_eq!(double, light.start - t..light.end + t, "{size}");
                assert!(
                    heavy.start <= light.start && light.end <= heavy.end,
                    "{size}"
                );
            }

            for (ch, seen) in &seen {
                let what = format!("{ch} in {size}");
                assert!(seen.stays_in_its_cell(), "{what}");
                let (right, bottom) = (seen.width - 1, seen.height - 1);
                let arms = match ch {
                    '\u{256d}' => [NONE, LIGHT, LIGHT, NONE],
                    '\u{256e}' => [NONE, NONE, LIGHT, LIGHT],
                    '\u{256f}' => [LIGHT, NONE, NONE, LIGHT],
                    '\u{2570}' => [LIGHT, LIGHT, NONE, NONE],
                    '\u{2571}'..='\u{2573}' => {
                        // From corner to corner, and nowhere else at the edge.
                        assert_eq!(seen.pieces(), 1, "{what}");
                        let middle = seen.row(bottom / 2);
                        assert!(
                            middle[right / 2].max(middle[right.div_ceil(2)]) > 120,
                            "{what}"
                        );
                        for (edge, far) in [(seen.row(0), 3), (seen.column(0), 5)] {
                            let inner = &edge[t * far..edge.len() - t * far];
                            assert!(inner.iter().all(|&ink| ink == 0), "{what}");
                        }
                        continue;
                    }
                    _ => match crate::signs::arms_of(*ch) {
                        Some(arms) => arms.map(usize::from),
                        None => {
                            dashes_are_even(seen, *ch, &rows, &columns, &what);
                            continue;
                        }
                    },
                };
                let edges = [
                    seen.row(0),
                    seen.column(right),
                    seen.row(bottom),
                    seen.column(0),
                ];
                let [up, right_arm, down, left] = arms;
                assert_eq!(edges[0], columns[up], "up, {what}");
                assert_eq!(edges[1], rows[right_arm], "right, {what}");
                assert_eq!(edges[2], columns[down], "down, {what}");
                assert_eq!(edges[3], rows[left], "left, {what}");

                let doubles = arms.iter().filter(|&&arm| arm == DOUBLE).count();
                let lights = arms.iter().filter(|&&arm| arm == LIGHT).count();
                let passes =
                    (up == DOUBLE && down == DOUBLE) || (left == DOUBLE && right_arm == DOUBLE);
                let pieces = match (doubles, lights) {
                    (0, _) => 1,
                    (_, 0) => doubles,
                    (_, 1) if passes => 2,
                    _ => 1,
                };
                assert_eq!(seen.pieces(), pieces, "{what}");
                if matches!(ch, '\u{256d}'..='\u{2570}') {
                    continue;
                }

                // Up to where they meet the lines are straight.
                let (middle_x, middle_y) = (band(&columns[DOUBLE]), band(&rows[DOUBLE]));
                for y in 0..seen.height {
                    if y < middle_y.start {
                        assert_eq!(seen.row(y), edges[0], "row {y}, {what}");
                    } else if y >= middle_y.end {
                        assert_eq!(seen.row(y), edges[2], "row {y}, {what}");
                    }
                }
                for x in 0..seen.width {
                    if x < middle_x.start {
                        assert_eq!(seen.column(x), edges[3], "column {x}, {what}");
                    } else if x >= middle_x.end {
                        assert_eq!(seen.column(x), edges[1], "column {x}, {what}");
                    }
                }
                if up.max(down) == NONE || left.max(right_arm) == NONE {
                    continue;
                }
                // There a corner is filled, and no line goes on beyond it.
                let (across, along) = (
                    band(&columns[up.max(down)]),
                    band(&rows[left.max(right_arm)]),
                );
                for (x, y) in middle_y
                    .clone()
                    .flat_map(|y| middle_x.clone().map(move |x| (x, y)))
                {
                    let ink = seen.at(x, y) > 0;
                    if doubles == 0 && across.contains(&x) && along.contains(&y) {
                        assert!(ink, "a hole at {x}, {y}, {what}");
                    }
                    let tail = (up == NONE && y < along.start)
                        || (down == NONE && y >= along.end)
                        || (left == NONE && x < across.start)
                        || (right_arm == NONE && x >= across.end);
                    assert!(!(ink && tail), "a tail at {x}, {y}, {what}");
                }
            }
        }
    }

    fn dashes_are_even(seen: &Seen, ch: char, rows: &[Vec<u8>], columns: &[Vec<u8>], what: &str) {
        let n = ch as usize;
        // Light and heavy take turns, and two level ones come before two
        // upright ones.
        let weight = 1 + n % 2;
        let upright = n % 4 >= 2;
        let count = match ch {
            '\u{2504}'..='\u{2507}' => 3,
            '\u{2508}'..='\u{250b}' => 4,
            _ => 2,
        };
        let length = if upright { seen.height } else { seen.width };
        let across = |at: usize| {
            if upright {
                seen.row(at)
            } else {
                seen.column(at)
            }
        };
        let solid = if upright {
            &columns[weight]
        } else {
            &rows[weight]
        };
        let inked: Vec<bool> = (0..length)
            .map(|at| {
                let here = across(at);
                let ink = here.contains(&255);
                assert!(!ink || here == *solid, "{what}");
                ink
            })
            .collect();
        // Two cells of it, one behind the other.
        let twice = [inked.as_slice(), &inked].concat();
        let runs = twice.chunk_by(|a, b| a == b);
        let (dashes, gaps): (Vec<&[bool]>, _) = runs.partition(|run| run[0]);
        let lengths = |runs: &[&[bool]], skip: usize| {
            let inner = runs.iter().skip(skip).rev().skip(skip);
            let lengths: Vec<usize> = inner.map(|run| run.len()).collect();
            *lengths.iter().min().unwrap()..=*lengths.iter().max().unwrap()
        };
        if length >= count * 3 {
            assert_eq!(dashes.len(), count * 2, "{what}");
            assert!(
                !inked[0] && !inked[length - 1],
                "a gap at both ends, {what}"
            );
        }
        let gaps = lengths(&gaps, 1);
        assert_eq!(gaps.start(), gaps.end(), "one gap like the other, {what}");
        let dashes = lengths(&dashes, 1);
        assert!(dashes.end() - dashes.start() <= 1, "{what}");
    }

    /// Blocks that fill a cell together do so without a seam and without
    /// covering each other, and the signs of a prompt are there in every font.
    #[test]
    fn blocks_and_separators_fill_the_cell() {
        let Some(sizes) = cells_of_many_sizes() else {
            return;
        };
        for (size, mut r) in sizes {
            for family in ["", "Menlo"] {
                let m = r.metrics();
                let font = FontRequest {
                    family: family.into(),
                    line_height: if m.height_pt > 20.0 { 1.4 } else { 1.0 },
                    ..font(12.5)
                };
                r.update_font(&font, m.scale);
                let signs = ('\u{2580}'..='\u{259f}')
                    .chain('\u{e0a0}'..='\u{e0a3}')
                    .chain('\u{e0b0}'..='\u{e0b7}');
                let seen = see(&mut r, signs);
                let get = |ch: char| &seen.iter().find(|(of, _)| *of == ch).unwrap().1;
                let all = |seen: &Seen| {
                    (0..seen.height)
                        .flat_map(|y| seen.row(y))
                        .collect::<Vec<_>>()
                };
                for (ch, seen) in &seen {
                    let what = format!("{ch:?} in {family:?} {size}");
                    assert!(seen.stays_in_its_cell(), "{what}");
                    assert!(all(seen).iter().any(|&ink| ink > 60), "{what}");
                }
                for (one, other) in ["▀▄", "▌▐", "▘▟", "▝▙", "▖▜", "▗▛", "▚▞"]
                    .map(|pair| (pair.chars().next().unwrap(), pair.chars().last().unwrap()))
                {
                    let both = all(get(one)).into_iter().zip(all(get(other)));
                    let filled = both.map(|(a, b)| u16::from(a) + u16::from(b));
                    assert!(filled.min() == Some(255), "{one}{other} {size}");
                    let both = all(get(one)).into_iter().zip(all(get(other)));
                    assert!(
                        both.into_iter().all(|(a, b)| a == 0 || b == 0),
                        "{one}{other} {size}"
                    );
                }
                for ch in '\u{e0b0}'..='\u{e0b7}' {
                    let seen = get(ch);
                    let left = matches!(ch as u32 % 4, 2 | 3);
                    let towards = |x: usize| if left { seen.width - 1 - x } else { x };
                    let point = seen.column(towards(seen.width - 1));
                    assert!(point[seen.height / 2] > 100, "{ch:?} {size}");
                    if (ch as u32).is_multiple_of(2) {
                        // The flat side is closed, but for the soft corners.
                        let flat = seen.column(towards(0));
                        let inner = &flat[2..seen.height - 2];
                        assert!(inner.iter().all(|&ink| ink == 255), "{ch:?} {size}");
                    } else {
                        assert_eq!(seen.at(towards(0), seen.height / 2), 0, "{ch:?} {size}");
                    }
                    let mirror = char::from_u32(ch as u32 ^ 2).unwrap();
                    let mut other = seen.row(seen.height / 3);
                    other.reverse();
                    let near = get(mirror).row(seen.height / 3);
                    let mut both = near.iter().zip(&other);
                    assert!(both.all(|(a, b)| a.abs_diff(*b) <= 8), "{ch:?} {size}");
                }
            }
        }
    }

    /// A page of text as the engine shows it, without its cursor.
    struct Page {
        px: Vec<u8>,
        width: usize,
        m: CellMetrics,
    }

    impl Page {
        fn of(r: &mut MetalRenderer, (cols, rows): (usize, usize), text: &str) -> Self {
            let mut engine = TerminalEngine::new(cols, rows, 10);
            engine.feed(b"\x1b[?25l");
            engine.feed(text.as_bytes());
            let m = r.metrics();
            let w = (PAD_X_PT * 2.0 * m.scale + m.width_px * cols as f32) as u32;
            let h = (PAD_Y_PT * 2.0 * m.scale + m.height_px * rows as f32) as u32;
            let px = render_offscreen(r, &engine.snapshot(true, true), w, h);
            let width = w as usize;
            Self { px, width, m }
        }

        /// The pixels of some cells beside each other, row by row, as red,
        /// green and blue.
        fn cells(&self, cols: std::ops::Range<usize>, row: usize) -> Vec<Vec<[u8; 3]>> {
            let (w, h) = (self.m.width_px as usize, self.m.height_px as usize);
            let pad = |pt: f32| (pt * self.m.scale).round() as usize;
            let (x, y) = (pad(PAD_X_PT) + cols.start * w, pad(PAD_Y_PT) + row * h);
            let pixel = |x: usize, y: usize| {
                let at = (y * self.width + x) * 4;
                [self.px[at + 2], self.px[at + 1], self.px[at]]
            };
            (y..y + h)
                .map(|y| (x..x + cols.len() * w).map(|x| pixel(x, y)).collect())
                .collect()
        }

        fn is_blank(&self, cols: std::ops::Range<usize>, row: usize) -> bool {
            let back = TerminalPalette::default().background.to_rgb8();
            self.cells(cols, row).iter().flatten().all(|px| *px == back)
        }
    }

    /// Each style looks like itself, in the color a program gave it, goes on
    /// evenly from cell to cell, and stays below the text and in its cells.
    #[test]
    fn an_underline_has_its_style_and_its_color() {
        let Some(sizes) = cells_of_many_sizes() else {
            return;
        };
        let back = TerminalPalette::default().background.to_rgb8();
        for (size, mut r) in sizes {
            let m = r.metrics();
            let (w, h) = (m.width_px as usize, m.height_px as usize);
            let t = m.underline_thickness_px as usize;
            let baseline = h - m.descent_px as usize;
            for style in 1..=5 {
                let what = format!("style {style}, {size}");
                let text = format!("\r\n  \x1b[4:{style};58:2::255:0:0m        \x1b[m  ");
                let page = Page::of(&mut r, (12, 3), &text);
                for (cols, row) in [(0..12, 0), (0..2, 1), (10..12, 1), (0..12, 2)] {
                    assert!(page.is_blank(cols, row), "it leaves its cells, {what}");
                }
                let line = page.cells(2..10, 1);
                let inked = |px: &[u8; 3]| *px != back;
                let rows: Vec<usize> = (0..h).filter(|y| line[*y].iter().any(inked)).collect();
                assert!(rows[0] >= baseline, "{what}");
                let high = if matches!(style, 2 | 3) { t * 2 } else { t };
                assert_eq!(rows.len(), high, "{what}");
                let column = |x: usize| rows.iter().map(|y| line[*y][x]).collect::<Vec<_>>();
                if style == 3 {
                    let strength = |px: &[u8; 3]| usize::from(px[0] - back[0]);
                    for x in 0..w * 8 {
                        let ink: usize = column(x).iter().map(strength).sum();
                        assert!(ink > t * 150, "a gap at {x}, {what}");
                        assert_eq!(column(x), column(x % w), "{what}");
                        assert!(column(x).iter().all(|px| px[1] <= back[1]), "{what}");
                    }
                    assert!((0..w).any(|x| strength(&column(x)[0]) > 150), "{what}");
                    assert!((0..w).any(|x| strength(&column(x)[0]) < 100), "{what}");
                    continue;
                }
                let strict = rows.iter().flat_map(|y| &line[*y]);
                assert!(
                    strict.clone().all(|px| *px == back || *px == [255, 0, 0]),
                    "{what}"
                );
                let step = match style {
                    4 => t * 2,
                    5 => t * 4,
                    _ => 0,
                };
                // The same step from the first column of the row on.
                for x in 0..w * 8 {
                    let on = step == 0 || (x + 2 * w) % step < step / 2;
                    assert_eq!(column(x).iter().all(inked), on, "at {x}, {what}");
                }
                if style == 2 {
                    assert_eq!(rows[t] - rows[t - 1], t + 1, "{what}");
                }
            }
            // One without a color of its own has that of the text.
            let page = Page::of(&mut r, (4, 1), "\x1b[32;4m  \x1b[4:3m  ");
            let green = |px: &[u8; 3]| px[1] > 80 && px[1] / 2 > px[0];
            for cols in [0..2, 2..4] {
                let inked = page.cells(cols, 0).concat();
                assert!(inked.iter().any(green), "{size}");
            }
            // A wide character has it under both of its cells.
            let page = Page::of(&mut r, (4, 1), "\x1b[4:3;58:2::255:0:0m漢");
            let red = |px: &[u8; 3]| px[0] > 200 && px[1] < 60;
            for cols in [0..1, 1..2] {
                assert!(page.cells(cols, 0).iter().flatten().any(red), "{size}");
            }
        }
    }

    /// The grid has the parts of one picture in cells of their own. It is drawn
    /// over the first two, and the others stay empty.
    #[test]
    fn what_is_one_picture_is_drawn_as_one() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        for (text, cells) in [
            ("🇫🇷", 2),
            ("👍🏽", 4),
            ("☝🏽", 3),
            ("👨\u{200d}👩\u{200d}👧", 6),
            ("👩🏻\u{200d}🤝\u{200d}👨🏿", 10),
            ("🏳\u{fe0f}\u{200d}🌈", 3),
        ] {
            let page = Page::of(&mut r, (16, 1), &format!("{text}|"));
            assert!(page.is_blank(2..cells, 0), "{text}, the cells of the rest");
            assert!(!page.is_blank(cells..cells + 1, 0), "{text}, what follows");
            let picture = page.cells(0..2, 0);
            let colored = |px: &&[u8; 3]| px[0].abs_diff(px[2]) > 40;
            assert!(
                picture.iter().flatten().filter(colored).count() > 50,
                "{text}"
            );
            let first: String = text.chars().take(1).collect();
            let first = Page::of(&mut r, (16, 1), &first);
            assert!(
                picture != first.cells(0..2, 0),
                "{text} is its first part only"
            );
        }
    }

    /// Where the font has several pictures, each part is in its own cell as if
    /// it stood there alone.
    #[test]
    fn what_is_several_pictures_stays_in_its_cells() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        // What is shown, and the same with blanks between what belongs apart.
        for (text, apart) in [
            ("🇽🇽", ["🇽 ", "\x1b[1C🇽"]),
            ("🇫🇷🇫", ["🇫🇷 ", "\x1b[2C🇫"]),
            // Counted in pairs, no flag begins at the second letter.
            ("🇽🇫🇷", ["🇽🇫", "\x1b[2C🇷"]),
            ("😀🏽", ["😀", "\x1b[2C🏽"]),
            ("👍🏽\u{200d}🦄", ["👍🏽", "\x1b[4C🦄"]),
            ("日🏽", ["日", "\x1b[2C🏽"]),
        ] {
            let whole = Page::of(&mut r, (12, 1), text);
            let [first, second] = apart.map(|part| Page::of(&mut r, (12, 1), part));
            let back = TerminalPalette::default().background.to_rgb8();
            let drawn = [&whole, &first, &second].map(|page| page.cells(0..12, 0).concat());
            for ((is, a), b) in drawn[0].iter().zip(&drawn[1]).zip(&drawn[2]) {
                // Two pictures can overlap a little.
                assert!(is == a || is == b || (*a != back && *b != back), "{text}");
            }
        }
        // Two rows, or a cell between them, are not side by side.
        let page = Page::of(&mut r, (4, 2), "\x1b[1;4H🇫🇷");
        assert!(!page.is_blank(3..4, 0) && !page.is_blank(0..1, 1));
    }

    /// The letters of flags are in the font of the emoji and have no color
    /// there.
    #[test]
    fn a_sign_without_colors_has_that_of_the_text() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        let green = TerminalPalette::default().ansi[2].to_rgb8();
        for sign in ["🇫", "🇽🇽", "🀀", "a\u{fe0f}"] {
            let page = Page::of(&mut r, (6, 1), &format!("\x1b[32m{sign}"));
            let cells = page.cells(0..4, 0).concat();
            let close = |px: &&[u8; 3]| px.iter().zip(green).all(|(a, b)| a.abs_diff(b) < 60);
            assert!(cells.iter().filter(close).count() > 5, "{sign}");
            let stronger = |px: &[u8; 3]| px.iter().zip(green).any(|(is, most)| *is > most.max(13));
            assert!(!cells.iter().any(stronger), "{sign}");
        }
    }

    /// A program can give a character as many marks as it likes, and some of
    /// them are pictures that stand beside it.
    #[test]
    fn a_picture_with_many_marks_does_not_cover_the_row() {
        let Some(mut r) = test_renderer(12.5, 2.0) else {
            return;
        };
        for sign in ["🚀", "☎"] {
            let text = format!("{sign}{}", "\u{20e3}".repeat(300));
            let page = Page::of(&mut r, (12, 1), &text);
            assert!(!page.is_blank(0..1, 0), "{sign}");
            assert!(page.is_blank(3..12, 0), "{sign}");
        }
    }
}
