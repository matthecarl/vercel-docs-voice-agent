import greeter from "./greeter"
import vaAgent from "./vaAgent"
import elasticExpert from "./elasticBlogsAgent"
import medicareAgent from "./medicareAgent"
import irsAgent from "./irsAgent"
import { injectTransferTools } from "../utility"
import bioguideAgent from "./bioguideAgent"
import vercelExpert from "./vercelAgent"

greeter.downstreamAgents = [vaAgent, elasticExpert, medicareAgent, irsAgent, bioguideAgent, vercelExpert]
vaAgent.downstreamAgents = [elasticExpert, medicareAgent, greeter, irsAgent, bioguideAgent, vercelExpert]
elasticExpert.downstreamAgents = [vaAgent, medicareAgent, greeter, irsAgent, bioguideAgent, vercelExpert]
medicareAgent.downstreamAgents = [vaAgent, elasticExpert, greeter, irsAgent, bioguideAgent, vercelExpert]
irsAgent.downstreamAgents = [vaAgent, elasticExpert, greeter, medicareAgent, bioguideAgent, vercelExpert]

bioguideAgent.downstreamAgents = [vaAgent, elasticExpert, greeter, medicareAgent, irsAgent, vercelExpert]
vercelExpert.downstreamAgents = [greeter, elasticExpert, vaAgent, medicareAgent, irsAgent, bioguideAgent]

// Vercel is last: reachable by transfer, never the default agent (agents[0] is selected on load).
const agents = injectTransferTools([greeter, bioguideAgent, elasticExpert, vaAgent, medicareAgent, irsAgent, vercelExpert])

export default agents
