// A geração do pacote para quando há cena em dúvida de nuvem: o analista decide e gera de novo
import type { PendingImageReview } from '../../service/seriesHighResImages.js';
import { DomainError } from './domainError.js';

export class ImageReviewRequiredError extends DomainError {
	public readonly pending: PendingImageReview[];

	constructor(pending: PendingImageReview[]) {
		const years = pending.map((review) => review.year).join(', ');
		super('ERR_IMAGE_REVIEW_REQUIRED', `Há dúvida de nuvem sobre o lote no(s) ano(s) ${years}. Aprove ou recuse cada imagem para gerar o pacote.`);
		this.pending = pending;
	}
}
