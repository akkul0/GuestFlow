import { FastifyInstance } from 'fastify'
import { authenticate } from '../../common/guards/auth.guard'
import { AiService } from './ai.service'

export async function aiRoutes(app: FastifyInstance) {
  const aiService = new AiService(app)

  app.addHook('preHandler', authenticate)

  // POST /ai/translate
  app.post<{ Body: { text: string; targetLanguage: string } }>('/translate', {
    schema: {
      tags: ['AI'],
      summary: 'Translate text to target language',
      body: {
        type: 'object',
        required: ['text', 'targetLanguage'],
        properties: {
          text: { type: 'string', maxLength: 5000 },
          targetLanguage: { type: 'string', maxLength: 40 },
        },
      },
    },
    handler: async (request, reply) => {
      const { text, targetLanguage } = request.body
      const translated = await aiService.translateMessage(text, targetLanguage)
      return reply.send({ translated, original: text, targetLanguage })
    },
  })

  // POST /ai/detect-language
  app.post<{ Body: { text: string } }>('/detect-language', {
    schema: {
      tags: ['AI'],
      summary: 'Detect language of text',
      body: {
        type: 'object',
        required: ['text'],
        properties: {
          text: { type: 'string', maxLength: 5000 },
        },
      },
    },
    handler: async (request, reply) => {
      const language = await aiService.detectLanguage(request.body.text)
      return reply.send({ language })
    },
  })
}
