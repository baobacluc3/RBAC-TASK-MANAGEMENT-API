import { IsIn } from 'class-validator';

export class UpdateOrganizationMemberDto {
  @IsIn(['ACTIVE', 'INVITED', 'SUSPENDED'])
  status!: 'ACTIVE' | 'INVITED' | 'SUSPENDED';
}
