New-Item -ItemType Directory -Force -Path .\src\remill | Out-Null
Copy-Item .\native\remill\dist\web\remill-lift-22.js, .\native\remill\dist\web\remill-lift-22.wasm -Destination .\src\remill\
New-Item -ItemType Directory -Force -Path .\public\remill | Out-Null
Copy-Item .\native\remill\dist\share\remill\22\semantics\amd64.bc -Destination .\public\remill\