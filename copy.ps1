mkdir -p ./src/remill/
Copy-Item ./remill/dist/web/remill-lift-22.js, ./remill/dist/web/remill-lift-22.wasm, ./remill/remill.js -Destination .\src\remill\
Copy-Item ./remill/dist/share/remill/22/semantics/amd64.bc -Destination .\src\remill\