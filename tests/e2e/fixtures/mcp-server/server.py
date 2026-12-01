"""fx-mcp: minimal MCP-style stdio JSON-RPC server (one JSON message per line). Tools: add(a,b)."""
import json, sys
TOOLS = [{"name": "add", "description": "Add two integers", "inputSchema": {"type": "object", "required": ["a", "b"], "properties": {"a": {"type": "integer"}, "b": {"type": "integer"}}}}]
for line in sys.stdin:
    try: m = json.loads(line)
    except Exception: continue
    i, meth = m.get("id"), m.get("method")
    if meth == "initialize": r = {"protocolVersion": "2025-03-26", "capabilities": {"tools": {}}, "serverInfo": {"name": "fx-mcp", "version": "1.0.0"}}
    elif meth == "tools/list": r = {"tools": TOOLS}
    elif meth == "tools/call":
        a = m["params"].get("arguments", {}); r = {"content": [{"type": "text", "text": str(int(a["a"]) + int(a["b"]))}]}
    else:
        if i is not None: print(json.dumps({"jsonrpc": "2.0", "id": i, "error": {"code": -32601, "message": "no such method"}}), flush=True)
        continue
    if i is not None: print(json.dumps({"jsonrpc": "2.0", "id": i, "result": r}), flush=True)
