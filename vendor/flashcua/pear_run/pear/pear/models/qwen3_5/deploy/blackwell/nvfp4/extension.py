from pear.models.qwen3_5.cuda_extension import CudaExtension


def _block_tables_hold_kv_blocks() -> bool:
    """Newer vLLM keeps the manager's block ids in the V2 runner's block tables; 0.28 expands them to kernel blocks."""
    from vllm.v1.kv_cache_interface import KVCacheGroup

    return "block_size" in KVCacheGroup.__dataclass_fields__


class BlackwellNvfp4Extension(CudaExtension):
    """The decode megakernel of blackwell/nvfp4/csrc/ as torch.ops.pear_deploy_blackwell_nvfp4, built at first use."""

    OP_NAMESPACE = "pear_deploy_blackwell_nvfp4"
    # no fast math: the kernel reproduces the lowerings of the kernels it replaces (div.full, ex2.approx, rsqrt.approx)
    # no -std: torch adds the C++ standard its headers need
    CUDA_FLAGS = ("-O3", "-lineinfo", "-DCCCL_DISABLE_CTK_COMPATIBILITY_CHECK")
    if _block_tables_hold_kv_blocks():
        CUDA_FLAGS = (*CUDA_FLAGS, "-DPEAR_BT_KV_BLOCKS")
    LINK_FLAGS = ()
