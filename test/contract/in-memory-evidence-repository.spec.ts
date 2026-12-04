import { InMemoryEvidenceRepository } from '../support/fakes.js'
import { evidenceRepositoryContract } from './evidence-repository.contract.js'

evidenceRepositoryContract('InMemoryEvidenceRepository', () => new InMemoryEvidenceRepository())
