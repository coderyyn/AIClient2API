# JSON 改图与 Edge pool 验收

`POST /v1/images/edits` 和 `/openai-codex-oauth/v1/images/edits` 同时接受 multipart 文件及 JSON `images: [{image_url: "https://..."}]`。
JSON URL 仅支持绝对 HTTP/HTTPS 地址，不支持内嵌凭据、空白、相对地址或 data URL；原始 URL 按顺序传给现有 Codex 图片链路，2API 不下载参考图。
无效 JSON、非对象 body、缺失/空 images 和非法 image_url 返回 400；不支持或缺失 Content-Type 返回 415；请求体超限仍为 413。参数错误不会选择凭据或调用上游。

multipart 的 image、image[]、重复与混合文件字段保持上传顺序。mask 保持原模型行为：2.6 转发，旧 Responses 改图链路不转发。本次同时修复 2.6 仅带 mask、没有其他图片工具选项时选项对象未初始化的问题。

## 本地回归

在仓库根目录运行：

```powershell
npx.cmd jest --runInBand tests/image-edits-json.test.js tests/image-edits-multipart.test.js tests/image-provider-routing.test.js tests/image-generation-error-audit.test.js
```

新增测试经过实际请求 handler、转换器和 Codex 服务，mock 最终 HTTP transport，检查图片数量及顺序、2.6 edits 路径、520 重试输入、multipart 和 mask，并解码 mock 返回的真实 PNG。它不证明生产上游已接受远程 URL。

## 生产验收命令（需要部署与真实调用授权后执行）

PowerShell 7；在仓库根目录执行。通过环境变量 `EDGE_BASE_URL`、`EDGE_KEY` 提供实际 Edge 地址和业务密钥；不把密钥写进脚本或提交。下列命令会发送一次真实图片请求，可能计费。输出目录位于系统临时目录，不提交响应图片及原始响应。

```powershell
if (-not $env:EDGE_BASE_URL -or -not $env:EDGE_KEY) { throw '需要 EDGE_BASE_URL 和 EDGE_KEY 环境变量' }
$acceptDir = Join-Path ([IO.Path]::GetTempPath()) ('image-edits-accept-' + [guid]::NewGuid())
New-Item -ItemType Directory -Path $acceptDir | Out-Null
$requestFile = Join-Path $acceptDir 'request.json'
$headersFile = Join-Path $acceptDir 'headers.txt'
$responseFile = Join-Path $acceptDir 'response.json'
$payload = @{
    model = 'gpt-image-2'
    prompt = '把图标中的蓝色改成绿色，保留原形状'
    images = @(@{ image_url = 'https://raw.githubusercontent.com/github/explore/main/topics/python/python.png' })
    size = '1024x1024'
    n = 1
    response_format = 'b64_json'
}
[IO.File]::WriteAllText($requestFile, ($payload | ConvertTo-Json -Depth 5), [Text.UTF8Encoding]::new($false))
$status = curl.exe --silent --show-error --max-time 300 `
    --request POST ($env:EDGE_BASE_URL.TrimEnd('/') + '/v1/images/edits') `
    --header "Authorization: Bearer $env:EDGE_KEY" `
    --header 'X-AI-Provider: pool' `
    --header 'Content-Type: application/json' `
    --data-binary "@$requestFile" `
    --dump-header $headersFile --output $responseFile --write-out '%{http_code}'
if ($LASTEXITCODE -ne 0 -or $status -ne '200') { throw "请求未成功：HTTP $status；证据位于 $acceptDir" }
Get-Content -LiteralPath $headersFile | Select-String -Pattern 'request-id|ai-provider'
node --input-type=module -e 'import fs from "node:fs"; import path from "node:path"; import sharp from "sharp"; const p=process.argv[1]; const body=JSON.parse(fs.readFileSync(p,"utf8")); if(body.data?.length!==1 || !body.data[0].b64_json) throw new Error("missing image"); const bytes=Buffer.from(body.data[0].b64_json,"base64"); const image=sharp(bytes); const m=await image.metadata(); await image.raw().toBuffer(); if(m.width!==1024 || m.height!==1024) throw new Error("unexpected dimensions"); fs.writeFileSync(path.join(path.dirname(p),"decoded."+m.format),bytes); console.log(JSON.stringify({format:m.format,width:m.width,height:m.height,bytes:bytes.length}));' $responseFile
if ($LASTEXITCODE -ne 0) { throw '图片解码或尺寸验证失败' }
Write-Host "验收证据目录：$acceptDir"
```

## 两端请求关联与通过条件

1. 保存 Edge 返回的 request ID，在 Edge 请求详情/attempts 中确认本次 provider 为 `pool`，且没有走其他渠道；记录 client_model、upstream_model、状态、时间和 upstream_request_id。客户端模型与 pool 上游模型可能因现有映射不同，不能只根据请求 body 推断。
2. 用该 attempt 的 upstream_request_id 查询 2API 的请求审计。默认文件为 `/app/configs/request-audit/audit-YYYY-MM-DD.jsonl`（具体挂载目录按部署配置）。只读检索示例：`rg -F -- '<upstream_request_id>' /app/configs/request-audit/audit-YYYY-MM-DD.jsonl`。
3. 确认 2API 记录的 requestId 与 Edge upstream_request_id 一致，原始路径为 `/openai-codex-oauth/v1/images/edits`、规范化路径为 `/v1/images/edits`，成功状态、时间、实际模型相符。Edge 自身 request ID 可以与 2API ID 不同，必须保存映射证据。
4. 打开已完整解码的图片，检查蓝色改为绿色且形状保留。仅有 HTTP 200、可解码图片或健康检查均不足以证明参考图被实际采用。
5. 交付脱敏记录：Edge request ID → 2API request ID、provider、实际模型、两端成功状态、图片尺寸/解码及目视结果。任一项缺失，验收标为未完成；不得回退其他渠道后报告 pool 成功。

历史复现定位：北京时间 2026-12-07 09:51:33，2API request ID `f0087a06-2e86-4f03-91ef-d21ff2099d25`。新验收必须使用新请求的证据。
