import { lift } from "./remill/remill.js"

const ir = await lift('4801d8c3', 0x1000);  
console.log(ir)