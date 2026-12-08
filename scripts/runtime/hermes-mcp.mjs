// 校验不同 Hermes 版本的 MCP 客户端，并真正加载新版本延迟导入的 SDK。
export function hermesMcpCheckPython() {
  return [
    'import importlib.util',
    'import mcp',
    'for module in ("tools.mcp_tool", "tools.mcp.client", "tools.mcp.connection"):',
    '    try:',
    '        spec = importlib.util.find_spec(module)',
    '    except ModuleNotFoundError as exc:',
    // 旧版本可能没有 tools.mcp 包；但不能吞掉包初始化时缺少其他依赖的异常。
    '        if exc.name != module and not module.startswith(f"{exc.name}."):',
    '            raise',
    '        continue',
    '    if spec is not None:',
    '        client = importlib.import_module(module)',
    '        break',
    'else:',
    '    raise ModuleNotFoundError("No supported Hermes MCP client module found")',
    'ensure_sdk = getattr(client, "_ensure_mcp_sdk", None)',
    'if ensure_sdk is not None:',
    '    assert ensure_sdk(), getattr(client, "_MCP_SDK_IMPORT_ERROR", module)',
    'assert client._MCP_AVAILABLE, module',
    'assert importlib.util.find_spec("websockets") is not None, "websockets is not installed"',
  ].join('\n')
}
