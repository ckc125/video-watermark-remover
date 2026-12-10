"""
STTN (Spatial-Temporal Transformer Networks) — 模型定义
=======================================================
从 VSR (YaoFANGUK/video-subtitle-remover) 的 auto_sttn.py 移植，
专为 640×120 固定输入尺寸设计（patchsize 约束）。

原始论文: Learning Joint Spatial-Temporal Transformations for Video Inpainting (ECCV 2020)
官方 repo: https://github.com/researchmm/STTN

使用方式:
    model = InpaintGenerator()
    model.load_state_dict(torch.load('sttn.pth')['netG'], strict=True)
    model.eval()

推理接口:
    feats = model.encoder(frames.view(T, 3, H, W))     # 所有帧编码一次
    pred_feat = model.infer(feats[neighbor_ids + ref_ids])  # 滑窗推理
    pred_img = torch.tanh(model.decoder(pred_feat[:len(neighbor_ids)]))
"""

import math
import torch
import torch.nn as nn
import torch.nn.functional as F


class InpaintGenerator(nn.Module):
    """STTN 视频修复生成器 — 多帧联合推理。

    输入尺寸约束: 内部 encoder/decoder 下采样 4x。
    VSR 的 auto_sttn 用 patchsize=[(80,15),(32,6),(10,5),(5,3)]
    对 encoder 输出特征图 (160×30) 做 multi-scale attention。
    所以输入必须是 640×120 (H×W)。"""

    def __init__(self, init_weights=True):
        super().__init__()
        channel = 256
        stack_num = 8
        patchsize = [(80, 15), (32, 6), (10, 5), (5, 3)]
        blocks = []
        for _ in range(stack_num):
            blocks.append(TransformerBlock(patchsize, hidden=channel))
        self.transformer = nn.Sequential(*blocks)

        self.encoder = nn.Sequential(
            nn.Conv2d(3, 64, kernel_size=3, stride=2, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 64, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 128, kernel_size=3, stride=2, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(128, channel, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
        )

        self.decoder = nn.Sequential(
            deconv(channel, 128, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(128, 64, kernel_size=3, stride=1, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            deconv(64, 64, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(64, 3, kernel_size=3, stride=1, padding=1),
        )

        if init_weights:
            self._init_weights()

    def forward(self, masked_frames):
        """完整 forward: (B, T, C, H, W) → (B*T, C, H, W)"""
        b, t, c, h, w = masked_frames.size()
        enc_feat = self.encoder(masked_frames.view(b * t, c, h, w))
        _, c, h, w = enc_feat.size()
        enc_feat = self.transformer({'x': enc_feat, 'b': b, 'c': c})['x']
        output = self.decoder(enc_feat)
        return torch.tanh(output)

    def infer(self, feat):
        """滑窗推理: feat shape (T_selected, C, h, w) → (T_selected, C, h, w)

        只跑 transformer，decoder 由外部按需调用（避免对参考帧做无意义解码）。"""
        t, c, _, _ = feat.size()
        enc_feat = self.transformer({'x': feat, 'b': 1, 'c': c})['x']
        return enc_feat

    def _init_weights(self):
        def init_func(m):
            classname = m.__class__.__name__
            if classname.find('Conv') != -1 or classname.find('Linear') != -1:
                if hasattr(m, 'weight') and m.weight is not None:
                    nn.init.xavier_normal_(m.weight.data, gain=0.02)
                if hasattr(m, 'bias') and m.bias is not None:
                    nn.init.constant_(m.bias.data, 0.0)
            elif classname.find('LeakyReLU') != -1:
                pass
        self.apply(init_func)


class deconv(nn.Module):
    """上采样 + Conv2d"""

    def __init__(self, in_ch, out_ch, kernel_size=3, padding=0):
        super().__init__()
        self.conv = nn.Conv2d(in_ch, out_ch, kernel_size=kernel_size,
                              stride=1, padding=padding)

    def forward(self, x):
        x = F.interpolate(x, scale_factor=2, mode='bilinear', align_corners=True)
        return self.conv(x)


# #############################################################################
# # Transformer 组件
# #############################################################################

class Attention(nn.Module):
    """Scaled Dot Product Attention"""

    def forward(self, query, key, value):
        scores = torch.matmul(query, key.transpose(-2, -1)) / math.sqrt(query.size(-1))
        p_attn = F.softmax(scores, dim=-1)
        return torch.matmul(p_attn, value), p_attn


class MultiHeadedAttention(nn.Module):
    """Multi-Scale Patch-based Attention"""

    def __init__(self, patchsize, d_model):
        super().__init__()
        self.patchsize = patchsize
        self.query_embedding = nn.Conv2d(d_model, d_model, kernel_size=1, padding=0)
        self.value_embedding = nn.Conv2d(d_model, d_model, kernel_size=1, padding=0)
        self.key_embedding = nn.Conv2d(d_model, d_model, kernel_size=1, padding=0)
        self.output_linear = nn.Sequential(
            nn.Conv2d(d_model, d_model, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
        )
        self.attention = Attention()

    def forward(self, x, b, c):
        bt, _, h, w = x.size()
        t = bt // b
        d_k = c // len(self.patchsize)
        output = []
        _query = self.query_embedding(x)
        _key = self.key_embedding(x)
        _value = self.value_embedding(x)
        for (pw, ph), query, key, value in zip(
            self.patchsize,
            torch.chunk(_query, len(self.patchsize), dim=1),
            torch.chunk(_key, len(self.patchsize), dim=1),
            torch.chunk(_value, len(self.patchsize), dim=1),
        ):
            out_w, out_h = w // pw, h // ph
            # Reshape for per-patch attention
            query = query.view(b, t, d_k, out_h, ph, out_w, pw)
            query = query.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(
                b, t * out_h * out_w, d_k * ph * pw
            )
            key = key.view(b, t, d_k, out_h, ph, out_w, pw)
            key = key.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(
                b, t * out_h * out_w, d_k * ph * pw
            )
            value = value.view(b, t, d_k, out_h, ph, out_w, pw)
            value = value.permute(0, 1, 3, 5, 2, 4, 6).contiguous().view(
                b, t * out_h * out_w, d_k * ph * pw
            )
            y, _ = self.attention(query, key, value)
            # Reshape back
            y = y.view(b, t, out_h, out_w, d_k, ph, pw)
            y = y.permute(0, 1, 4, 2, 5, 3, 6).contiguous().view(bt, d_k, h, w)
            output.append(y)
        output = torch.cat(output, 1)
        return self.output_linear(output)


class FeedForward(nn.Module):
    """Standard 2-layer Transformer FFN"""

    def __init__(self, d_model):
        super().__init__()
        self.conv = nn.Sequential(
            nn.Conv2d(d_model, d_model, kernel_size=3, padding=2, dilation=2),
            nn.LeakyReLU(0.2, inplace=True),
            nn.Conv2d(d_model, d_model, kernel_size=3, padding=1),
            nn.LeakyReLU(0.2, inplace=True),
        )

    def forward(self, x):
        return self.conv(x)


class TransformerBlock(nn.Module):
    """Transformer Block = MultiHeadAttention + FeedForward with residual"""

    def __init__(self, patchsize, hidden=128):
        super().__init__()
        self.attention = MultiHeadedAttention(patchsize, d_model=hidden)
        self.feed_forward = FeedForward(hidden)

    def forward(self, x):
        x, b, c = x['x'], x['b'], x['c']
        x = x + self.attention(x, b, c)
        x = x + self.feed_forward(x)
        return {'x': x, 'b': b, 'c': c}
