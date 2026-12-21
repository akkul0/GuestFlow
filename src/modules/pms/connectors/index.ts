import { Connector } from '../types'
import { custom } from './custom'
import { elektraweb } from './elektraweb'
import { opera } from './opera'

const push: Connector = {
  key: 'PUSH',
  name: 'PMS bize göndersin',
  mode: 'push',
  description: 'Programınız ya da bir aktarım aracı, konaklayanları StayLine adresine kendisi yollar.',
  fields: [],
}

export const CONNECTORS: Connector[] = [elektraweb, opera, custom, push]
export const connectorByKey = (key: string) => CONNECTORS.find((c) => c.key === key)
